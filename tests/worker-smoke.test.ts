// The real Worker on workerd (wrangler dev --local) against the fake GitHub: sign in, see the
// staff page, tap Mark reviewed, and find the commit in the fake. No Cloudflare account involved.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseFrontMatter } from "../frontmatter.ts";
import { REVIEW_BRANCH } from "../review-handler.ts";
import { buildReviewSites, wranglerConfig } from "../review-build.ts";
import { startFakeGitHub } from "./fake-github.ts";

const wrangler = join(import.meta.dir, "..", "node_modules", ".bin", "wrangler");
const work = mkdtempSync(join(tmpdir(), "folder2website-worker-"));
const files = {
  "docs/README.md": "---\ngenerated_by: docs generator\n---\n# Handbook\n\n- [Access](access.md)\n",
  "docs/access.md": "---\ngenerated_by: docs generator\nowner: platform\n---\n# Access\n\nKeys rotate monthly.\n",
};
const fake = startFakeGitHub({
  owner: "acme", repo: "handbook", files, clientId: "client-9", clientSecret: "client-secret-9",
  users: [{ login: "riley-moe", name: "Riley Moe", token: "tok-riley", code: "code-riley", permission: "write" }],
});
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
const port = freePort();
const base = `http://127.0.0.1:${port}`;
let proc: ReturnType<typeof Bun.spawn> | undefined;
let output = "";

beforeAll(async () => {
  const src = join(work, "src");
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(src, p.slice(5))), { recursive: true }); writeFileSync(join(src, p.slice(5)), c); }
  const dist = join(work, "dist");
  await buildReviewSites({ reader: src, staff: src, out: dist, history: () => [], quiet: true });
  const config = wranglerConfig({
    name: "f2w-review-smoke", assets: dist,
    env: { GITHUB_CLIENT_ID: "client-9", F2W_REVIEW_REPO: "acme/handbook", F2W_REVIEW_PATH: "docs", F2W_GITHUB_API: fake.url, F2W_GITHUB_WEB: fake.url },
  });
  writeFileSync(join(work, "wrangler.json"), JSON.stringify(config));
  // Locally, secrets come from .dev.vars, as `wrangler secret put` provides them when deployed.
  writeFileSync(join(work, ".dev.vars"), `GITHUB_CLIENT_SECRET=client-secret-9\nSESSION_SECRET=${"k".repeat(40)}\n`);
  proc = Bun.spawn([wrangler, "dev", "--local", "--config", join(work, "wrangler.json"), "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(freePort()), "--persist-to", join(work, "state"), "--show-interactive-dev-session=false", "--log-level", "warn"], {
    cwd: work, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(work, "logs"), CI: "1" },
  });
  for (const s of [proc.stdout, proc.stderr] as ReadableStream[]) (async () => { for await (const c of s) output += new TextDecoder().decode(c); })();
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(base + "/_review/healthz")).ok) return; } catch {}
    if (proc.exitCode !== null) break;
    await Bun.sleep(250);
  }
  throw new Error(`wrangler dev did not start:\n${output.slice(-2000)}`);
}, 90_000);
afterAll(async () => {
  if (proc && proc.exitCode === null) { proc.kill("SIGTERM"); await Promise.race([proc.exited, Bun.sleep(5000)]); if (proc.exitCode === null) proc.kill("SIGKILL"); }
  fake.stop();
  rmSync(work, { recursive: true, force: true });
});

const setCookie = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(name + "="))?.slice(name.length + 1);
// Follows redirects by hand so the session cookie travels with each hop, as a browser's would.
async function get(path: string, cookie = "") {
  let url = base + path;
  for (let i = 0; i < 5; i++) {
    const res = await fetch(url, { headers: { cookie }, redirect: "manual" });
    if (res.status < 300 || res.status >= 400 || !res.headers.get("location")?.startsWith("/")) return res;
    url = base + res.headers.get("location");
  }
  throw new Error("too many redirects");
}

test("wrangler dev: reader open, staff behind sign-in, a tap commits to the review branch", async () => {
  expect(existsSync(wrangler)).toBe(true);
  const reader = await get("/access.html");
  expect(reader.status).toBe(200);
  expect(await reader.text()).toContain("Not reviewed by a human yet");

  const gated = await fetch(base + "/_review/access.html", { redirect: "manual" });
  expect(gated.status).toBe(302);
  expect(gated.headers.get("location")).toBe("/_review/auth/login?next=%2F_review%2Faccess.html");

  const begin = await fetch(base + "/_review/auth/login?next=%2F_review%2Faccess.html", { redirect: "manual" });
  const state = new URL(begin.headers.get("location")!).searchParams.get("state")!;
  const back = await fetch(`${base}/_review/auth/callback?code=code-riley&state=${state}`, { redirect: "manual", headers: { cookie: `f2w_oauth=${setCookie(begin, "f2w_oauth")}` } });
  expect(back.status).toBe(302);
  const cookie = `f2w_session=${setCookie(back, "f2w_session")}`;

  const staff = await get(back.headers.get("location")!, cookie);
  expect(staff.status).toBe(200);
  const html = await staff.text();
  expect(html).toContain("signed in as Riley Moe");
  const form = html.match(/<form class="review-mark"[\s\S]*?<\/form>/)![0];
  const field = (n: string) => form.match(new RegExp(`name="${n}" value="([^"]*)"`))![1];

  const res = await fetch(base + "/_review/__review/mark", {
    method: "POST", redirect: "manual",
    headers: { cookie, accept: "application/json", "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ csrf: field("csrf"), file: field("file"), hash: field("hash"), back: field("back") }),
  });
  const body = await res.json();
  expect(res.status).toBe(200);
  expect(body.status).toMatch(/^Automatically generated · Reviewed by Riley Moe on /);
  const commit = fake.log(REVIEW_BRANCH)[0];
  expect(commit).toMatchObject({ author: "riley-moe", message: "docs(review): mark access.md reviewed" });
  expect(parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/access.md")!).data).toMatchObject({ owner: "platform", reviewed_by: "Riley Moe" });
  expect(fake.file("main", "docs/access.md")).toBe(files["docs/access.md"]);
  expect(fake.pulls).toHaveLength(1);
}, 60_000);
