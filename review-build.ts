#!/usr/bin/env bun
// Builds what the serverless staff review serves, ahead of time, because a Worker cannot build:
//   <out>/          the reader site (--review-status): the quiet status line, open to anyone
//   <out><mount>/   the staff site (--review) with a Mark reviewed hook on each new or changed page
//
//   bun review-build.ts --reader <docs-dir> --staff <docs-dir> --out <dir> [--mount /_review]
//                       [--worker <name>] [-- generator options]
//
// The mount is review.mount in the docs' manifest.json ("/_review" when unset); --mount overrides.
//
// With --worker it also writes <out>.wrangler.json, the Worker's config: settings come from the
// F2W_* and GITHUB_CLIENT_ID environment variables; the two secrets are set once with
// `wrangler secret put` and never pass through here.
//
// The staff folder should be docs-review/marks with the base branch merged in, which is what the
// mark endpoint checks a page against. Generator options after "--" go to both builds.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseFrontMatter, stripFrontMatter } from "./frontmatter.ts";
import { REVIEW_FILE, fingerprint, loadReviews, mark } from "./review.ts";
import { DEFAULT_MOUNT, manifestMount, normalize, normalizeMount } from "./review-core.ts";

// review.mount from the manifest the generator will read: --manifest among the generator
// options, else manifest.json in the docs folder.
export function mountFromManifest(dir: string, args: string[] = []) {
  const i = args.indexOf("--manifest");
  const p = i >= 0 && args[i + 1] ? resolve(dir, args[i + 1]) : join(dir, "manifest.json");
  try { return manifestMount(JSON.parse(readFileSync(p, "utf8"))); } catch { return normalizeMount(DEFAULT_MOUNT); }
}

// Every version a file has had, newest first, as raw text.
export type History = (rel: string) => Iterable<string> | AsyncIterable<string>;

// "What changed since the review" needs the text the reviewer saw. Front matter keeps only its
// fingerprint, so find that text in the file's history and put it in reviewed.json for the build.
// Returns a function that puts reviewed.json back as it was.
export async function addReviewedSnapshots(dir: string, history: History, { maxLookups = 50 } = {}) {
  const storePath = join(dir, REVIEW_FILE);
  const before = existsSync(storePath) ? await Bun.file(storePath).text() : null;
  const store = (await loadReviews(dir).catch(() => null)) ?? { version: 1 as const, pages: {} };
  let added = 0, lookups = 0;
  const files = markdownFiles(dir), have = new Set(files);
  for (const rel of files) {
    const raw = await Bun.file(join(dir, rel)).text();
    const fm = parseFrontMatter(raw).data;
    // A translation whose source page changed: find the source as it was when translated, for
    // "what changed in the source since". The source is the same path without the language part.
    const source = fm.source_hash && rel.replace(/\.[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*\.md$/, ".md");
    if (source && source !== rel && have.has(source) && !store.sources?.[fm.source_hash] && lookups < maxLookups
      && fm.source_hash !== fingerprint(await Bun.file(join(dir, source)).text())) {
      lookups++;
      for await (const old of history(source)) {
        if (fingerprint(old) === fm.source_hash) { (store.sources ??= {})[fm.source_hash] = normalize(stripFrontMatter(old)); added++; break; }
      }
    }
    if (!fm.review_hash || fm.review_hash === fingerprint(raw) || store.pages[rel]?.text) continue;
    if (lookups++ >= maxLookups) break;
    for await (const old of history(rel)) {
      if (fingerprint(old) === fm.review_hash) { mark(store, rel, old, fm.reviewed_by || "", fm.reviewed_at || ""); added++; break; }
    }
  }
  if (added) await Bun.write(storePath, JSON.stringify(store, null, 2) + "\n");
  return async () => {
    if (!added) return;
    if (before === null) rmSync(storePath, { force: true });
    else await Bun.write(storePath, before);
  };
}

function markdownFiles(dir: string, sub = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, sub), { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const rel = sub ? `${sub}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...markdownFiles(dir, rel));
    else if (e.name.endsWith(".md")) out.push(rel);
  }
  return out;
}

// The file's versions from git, for a staff folder that is a git checkout.
export function gitHistory(dir: string, depth = 30): History {
  return function* (rel) {
    const log = Bun.spawnSync(["git", "-C", dir, "log", `-n${depth}`, "--format=%H", "--", rel]);
    if (log.exitCode !== 0) return;
    for (const sha of log.stdout.toString().split("\n").filter(Boolean)) {
      const show = Bun.spawnSync(["git", "-C", dir, "show", `${sha}:./${rel}`]);
      if (show.exitCode === 0) yield show.stdout.toString();
    }
  };
}

const generator = join(import.meta.dir, "index.ts");
async function run(args: string[], env: Record<string, string | undefined>, quiet: boolean) {
  const proc = Bun.spawn([process.execPath, generator, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (!quiet) { process.stdout.write(out); process.stderr.write(err); }
  if (code !== 0) throw new Error(`folder2website ${args[0]} failed: ${err.trim().split("\n").slice(-5).join("\n") || `exit ${code}`}`);
}

export async function buildReviewSites(opts: { reader?: string; staff: string; out: string; mount?: string; args?: string[]; history?: History; quiet?: boolean }) {
  const args = opts.args ?? [];
  const mount = opts.mount != null ? normalizeMount(opts.mount) : mountFromManifest(resolve(opts.staff), args);
  const out = resolve(opts.out);
  rmSync(out, { recursive: true, force: true });
  if (mount && opts.reader) await run([resolve(opts.reader), "--review-status", ...args, "--out", out], process.env, !!opts.quiet);
  const staff = resolve(opts.staff);
  const restore = await addReviewedSnapshots(staff, opts.history ?? gitHistory(staff));
  try {
    // The staff build never sees deploy secrets, and asks the generator for the mark hooks.
    const env = { ...process.env, F2W_REVIEW_ACTIONS: "1" };
    for (const k of ["GITHUB_CLIENT_SECRET", "SESSION_SECRET", "GITHUB_TOKEN", "CLOUDFLARE_API_TOKEN"]) delete env[k];
    await run([staff, "--review", "--hide-commit-info", ...args, "--out", join(out, mount)], env, !!opts.quiet);
  } finally { await restore(); }
  return { out, staffOut: join(out, mount), mount };
}

// Non-secret settings the Worker reads; GITHUB_CLIENT_SECRET and SESSION_SECRET are Worker secrets.
const WORKER_VARS = ["GITHUB_CLIENT_ID", "F2W_REVIEW_REPO", "F2W_REVIEW_BASE", "F2W_REVIEW_PATH", "F2W_REVIEW_ORG", "F2W_REVIEW_PRIVATE", "F2W_REVIEW_URL", "F2W_GITHUB_API", "F2W_GITHUB_WEB", "F2W_INSECURE_COOKIES"];
export function wranglerConfig({ name, assets, mount = DEFAULT_MOUNT, env = process.env }: { name: string; assets: string; mount?: string; env?: Record<string, string | undefined> }) {
  const vars: Record<string, string> = { F2W_REVIEW_MOUNT: mount || "/" };
  for (const k of WORKER_VARS) if (env[k]) vars[k] = env[k]!;
  return {
    name,
    main: join(import.meta.dir, "worker.ts"),
    compatibility_date: "2025-11-01",
    // The Worker sees every request first, so nothing under the staff mount is ever served
    // without the sign-in check; reader pages pass straight through to the assets.
    assets: { directory: resolve(assets), binding: "ASSETS", run_worker_first: true },
    vars,
    // Reachable only at the custom domain added once in the dashboard: the OAuth callback and
    // the cookies belong to that hostname. Deploys leave a dashboard-added domain in place, so
    // the deploy token needs no zone permissions.
    workers_dev: false,
    preview_urls: false,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const dash = argv.indexOf("--");
  const own = dash < 0 ? argv : argv.slice(0, dash);
  const flag = (f: string) => { const i = own.indexOf(f); return i >= 0 ? own[i + 1] : undefined; };
  const staff = flag("--staff"), out = flag("--out");
  if (!staff || !out) {
    console.error("usage: bun review-build.ts --reader <docs-dir> --staff <docs-dir> --out <dir> [--mount /_review] [--worker <name>] [-- generator options]");
    process.exit(1);
  }
  try {
    const r = await buildReviewSites({ reader: flag("--reader"), staff, out, mount: flag("--mount"), args: dash < 0 ? [] : argv.slice(dash + 1) });
    console.log(`reader: ${relative(process.cwd(), r.out) || "."}  staff: ${relative(process.cwd(), r.staffOut)}`);
    const name = flag("--worker");
    if (name) {
      const cfgPath = r.out + ".wrangler.json";
      await Bun.write(cfgPath, JSON.stringify(wranglerConfig({ name, assets: r.out, mount: r.mount }), null, 2) + "\n");
      console.log(`worker config: ${relative(process.cwd(), cfgPath)}`);
    }
  } catch (e: any) { console.error(e.message); process.exit(1); }
}
