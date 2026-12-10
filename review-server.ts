// Staff review server: a logged-in copy of the --review site where a person with write access to
// the docs repo can mark a page reviewed with one tap. Marks are commits on docs-review/marks made
// with the reviewer's own GitHub token, gathered in one pull request into the base branch, so the
// published docs only change when someone merges that pull request.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, posix, resolve, sep } from "node:path";
import { parseFrontMatter, updateFrontMatter } from "./frontmatter.ts";
import { fingerprint, mark, reviewNote } from "./review.ts";

export const REVIEW_BRANCH = "docs-review/marks";
export const PR_TITLE = "docs: review marks";
const SESSION_COOKIE = "f2w_session";
const OAUTH_COOKIE = "f2w_oauth";
const SESSION_HOURS = 8;
// Access is checked at sign-in and again at least this often, so removing someone from the repo
// or the org locks them out within minutes rather than when their session ends.
const RECHECK_MS = 10 * 60 * 1000;
const REFRESH_MS = 60 * 1000;

export type ReviewServerConfig = {
  dir: string;
  port: number;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  repo: string;
  base: string;
  path: string;
  org?: string;
  privateRepo: boolean;
  publicUrl?: string;
  githubApi: string;
  githubWeb: string;
  buildArgs: string[];
  secureCookies: boolean;
  generator: string;
  log: (msg: string) => void;
  refreshMs?: number;
};

export function configFromEnv(env: Record<string, string | undefined>, { dir, port, buildArgs = [] }: { dir: string; port: number; buildArgs?: string[] }): ReviewServerConfig {
  const missing = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "SESSION_SECRET", "F2W_REVIEW_REPO"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`--review-server needs ${missing.join(", ")} (see "Staff review server" in the README)`);
  if (env.SESSION_SECRET!.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters (try: openssl rand -hex 32)");
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.F2W_REVIEW_REPO!)) throw new Error("F2W_REVIEW_REPO must look like owner/name");
  return {
    dir: resolve(dir), port,
    clientId: env.GITHUB_CLIENT_ID!, clientSecret: env.GITHUB_CLIENT_SECRET!, sessionSecret: env.SESSION_SECRET!,
    repo: env.F2W_REVIEW_REPO!, base: env.F2W_REVIEW_BASE || "main",
    path: (env.F2W_REVIEW_PATH || "").replace(/^\/+|\/+$/g, "").replace(/^\.$/, ""),
    org: env.F2W_REVIEW_ORG || undefined,
    // A public docs repo only needs public_repo, which leaves the reviewer's private repos out of
    // reach of the token this server holds. Private repos need the full repo scope.
    privateRepo: env.F2W_REVIEW_PRIVATE === "1",
    publicUrl: env.F2W_REVIEW_URL?.replace(/\/$/, ""),
    githubApi: (env.F2W_GITHUB_API || "https://api.github.com").replace(/\/$/, ""),
    githubWeb: (env.F2W_GITHUB_WEB || "https://github.com").replace(/\/$/, ""),
    buildArgs,
    // Browsers keep Secure cookies on http://localhost too, so only a plain-http deployment
    // behind something other than localhost would need this off.
    secureCookies: env.F2W_INSECURE_COOKIES !== "1",
    generator: join(import.meta.dir, "index.ts"),
    log: (m) => console.log(m),
  };
}

// --- sealed cookies: AES-256-GCM, so a cookie can be neither read nor altered without SESSION_SECRET.
type Session = { t: string; l: string; n: string; c: string; e: number; v: number };
const b64url = (b: Buffer) => b.toString("base64url");
function sealer(secret: string) {
  const key = createHash("sha256").update("folder2website review session\0" + secret).digest();
  return {
    seal(obj: object) {
      const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
      return b64url(Buffer.concat([iv, c.getAuthTag(), ct]));
    },
    open<T extends { e: number }>(s?: string): T | null {
      if (!s) return null;
      try {
        const raw = Buffer.from(s, "base64url");
        const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        d.setAuthTag(raw.subarray(12, 28));
        const obj = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
        return obj && typeof obj.e === "number" && obj.e > Date.now() ? obj : null;
      } catch { return null; }
    },
  };
}
const same = (a: string, b: string) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
function cookies(req: Request) {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// --- GitHub REST. Tokens only ever travel in the Authorization header; errors carry the status
// and GitHub's message, never the request headers.
class GitHubError extends Error { constructor(public status: number, message: string) { super(message); } }
function github(cfg: ReviewServerConfig) {
  return async function gh(token: string, method: string, path: string, body?: any): Promise<{ status: number; data: any }> {
    const res = await fetch(cfg.githubApi + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "folder2website-review-server",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  };
}
const encPath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

const escHtml = (s: string) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function plainPage(title: string, html: string, status = 200, headers: Record<string, string> = {}) {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title>
<style>body{font:17px/1.55 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 20px;color:#2a2b2a;background:#f8f6ef}@media(prefers-color-scheme:dark){body{color:#e6e4dc;background:#1c1d1c}a{color:#8fb8dc}}h1{font-size:1.3em}</style></head>
<body><h1>${escHtml(title)}</h1>${html}</body></html>`;
  return new Response(page, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
}

const MARK_CSS = `<style>
.review-mark{margin:-14px 0 26px}
.review-mark button{font:inherit;font-size:.95em;min-height:44px;padding:9px 18px;border-radius:10px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer}
.review-mark button:disabled{opacity:.6;cursor:default}
.review-mark .rm-msg{display:block;margin-top:8px;font-size:.9em;color:var(--muted)}
.review-mark .rm-msg:empty{display:none}
</style>`;
// Progressive enhancement: without JavaScript the form posts and the server redirects back to the
// rebuilt page; with it the page updates in place.
const MARK_JS = `<script>
document.addEventListener("submit", async (e) => {
  const f = e.target.closest && e.target.closest("form.review-mark");
  if (!f) return;
  e.preventDefault();
  const b = f.querySelector("button"), msg = f.querySelector(".rm-msg"), label = b.textContent;
  b.disabled = true; b.textContent = "Marking…"; msg.textContent = "";
  try {
    const r = await fetch(f.action, { method: "POST", body: new URLSearchParams(new FormData(f)), headers: { accept: "application/json", "x-csrf-token": f.elements.csrf.value }, credentials: "same-origin" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || "Could not mark this page. Try again.");
    const done = document.createElement("p"); done.className = "review-badge review-ok"; done.textContent = j.status;
    const badge = f.previousElementSibling;
    if (badge && badge.classList.contains("review-badge")) badge.replaceWith(done); else f.before(done);
    f.remove();
    for (const d of document.querySelectorAll('#sidebar [aria-current="page"] .review-dot')) { d.nextElementSibling?.classList.contains("sr-only") && d.nextElementSibling.remove(); d.remove(); }
  } catch (err) { b.disabled = false; b.textContent = label; msg.textContent = err.message; }
});
</script>`;

export async function startReviewServer(cfg: ReviewServerConfig) {
  const gh = github(cfg);
  const cookieJar = sealer(cfg.sessionSecret);
  const [owner] = cfg.repo.split("/");
  const prefix = cfg.path ? cfg.path + "/" : "";
  const sourceDir = join(cfg.dir, "source");
  mkdirSync(sourceDir, { recursive: true });
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${cfg.secureCookies ? "; Secure" : ""}`;

  // --- mirror of the review branch, rebuilt with --review whenever the branch moves
  const mirror = {
    head: "" as string,
    blobs: new Map<string, string>(), // docs-relative path -> blob sha
    md: new Map<string, string>(), // docs-relative path -> raw markdown
    storeRaw: null as string | null, // reviewed.json as committed, if any
    site: "" as string,
    buildError: "" as string,
    checkedAt: 0,
    builds: 0,
  };
  const snapshots = new Map<string, string | null>(); // "<file>@<review_hash>" -> raw markdown at review, or null
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  async function ensureBranch(token: string) {
    const ref = await gh(token, "GET", `/repos/${cfg.repo}/git/ref/heads/${encPath(REVIEW_BRANCH)}`);
    if (ref.status === 200) return ref.data.object.sha as string;
    if (ref.status !== 404) throw new GitHubError(ref.status, `could not read ${REVIEW_BRANCH}: ${ref.data?.message ?? ref.status}`);
    const baseRef = await gh(token, "GET", `/repos/${cfg.repo}/git/ref/heads/${encPath(cfg.base)}`);
    if (baseRef.status !== 200) throw new GitHubError(baseRef.status, `base branch ${cfg.base} not found`);
    const made = await gh(token, "POST", `/repos/${cfg.repo}/git/refs`, { ref: `refs/heads/${REVIEW_BRANCH}`, sha: baseRef.data.object.sha });
    if (made.status !== 201 && made.status !== 422) throw new GitHubError(made.status, `could not create ${REVIEW_BRANCH}: ${made.data?.message ?? made.status}`);
    cfg.log(`created ${REVIEW_BRANCH} from ${cfg.base}`);
    return baseRef.data.object.sha as string;
  }
  // Reviewers read what is on the base branch: bring it into the review branch before reading or marking.
  async function mergeBase(token: string) {
    const r = await gh(token, "POST", `/repos/${cfg.repo}/merges`, { base: REVIEW_BRANCH, head: cfg.base, commit_message: `Merge ${cfg.base} into ${REVIEW_BRANCH}` });
    if (r.status === 201 || r.status === 204) return;
    if (r.status === 409) throw new GitHubError(409, `${REVIEW_BRANCH} has a merge conflict with ${cfg.base}. Someone needs to resolve it on GitHub before more pages can be marked.`);
    throw new GitHubError(r.status, `could not merge ${cfg.base} into ${REVIEW_BRANCH}: ${r.data?.message ?? r.status}`);
  }

  async function syncMirror(token: string) {
    await ensureBranch(token);
    await mergeBase(token);
    const ref = await gh(token, "GET", `/repos/${cfg.repo}/git/ref/heads/${encPath(REVIEW_BRANCH)}`);
    if (ref.status !== 200) throw new GitHubError(ref.status, `could not read ${REVIEW_BRANCH}`);
    const head = ref.data.object.sha as string;
    if (head === mirror.head && mirror.site) return false;
    const tree = await gh(token, "GET", `/repos/${cfg.repo}/git/trees/${head}?recursive=1`);
    if (tree.status !== 200) throw new GitHubError(tree.status, "could not list the docs");
    if (tree.data.truncated) cfg.log("warning: GitHub truncated the file list; some docs may be missing");
    const wanted = new Map<string, string>();
    for (const e of tree.data.tree) if (e.type === "blob" && e.path.startsWith(prefix)) wanted.set(e.path.slice(prefix.length), e.sha);
    for (const [rel, sha] of wanted) {
      if (mirror.blobs.get(rel) === sha) continue;
      const blob = await gh(token, "GET", `/repos/${cfg.repo}/git/blobs/${sha}`);
      if (blob.status !== 200) throw new GitHubError(blob.status, `could not read ${prefix}${rel}`);
      const bytes = Buffer.from(blob.data.content, "base64");
      const dest = safeJoin(sourceDir, rel);
      if (!dest) continue;
      mkdirSync(dirname(dest), { recursive: true });
      await Bun.write(dest, bytes);
      mirror.blobs.set(rel, sha);
      if (rel.endsWith(".md")) mirror.md.set(rel, bytes.toString("utf8"));
      if (rel === "reviewed.json") mirror.storeRaw = bytes.toString("utf8");
    }
    for (const rel of [...mirror.blobs.keys()]) {
      if (wanted.has(rel)) continue;
      const dest = safeJoin(sourceDir, rel);
      if (dest) rmSync(dest, { force: true });
      mirror.blobs.delete(rel); mirror.md.delete(rel);
      if (rel === "reviewed.json") mirror.storeRaw = null;
    }
    await writeSnapshots(token);
    mirror.head = head;
    await buildSite();
    return true;
  }

  // "What changed since the review" needs the text the reviewer saw. Front matter only keeps its
  // fingerprint, so find that text in the file's history and hand it to the build as reviewed.json.
  async function writeSnapshots(token: string) {
    let store: any = { version: 1, pages: {} };
    if (mirror.storeRaw) { try { store = JSON.parse(mirror.storeRaw); store.pages ||= {}; } catch {} }
    let added = 0, lookups = 0;
    for (const [rel, raw] of mirror.md) {
      const fm = parseFrontMatter(raw).data;
      if (!fm.review_hash || fm.review_hash === fingerprint(raw) || store.pages[rel]?.text) continue;
      const key = `${rel}@${fm.review_hash}`;
      if (!snapshots.has(key) && lookups < 20) {
        lookups++;
        snapshots.set(key, null);
        const list = await gh(token, "GET", `/repos/${cfg.repo}/commits?sha=${encodeURIComponent(REVIEW_BRANCH)}&path=${encodeURIComponent(prefix + rel)}&per_page=30`);
        for (const c of list.status === 200 ? list.data : []) {
          const at = await gh(token, "GET", `/repos/${cfg.repo}/contents/${encPath(prefix + rel)}?ref=${c.sha}`);
          if (at.status !== 200) continue;
          const old = Buffer.from(at.data.content, "base64").toString("utf8");
          if (fingerprint(old) === fm.review_hash) { snapshots.set(key, old); break; }
        }
      }
      const old = snapshots.get(key);
      if (old) { mark(store, rel, old, fm.reviewed_by || "", fm.reviewed_at || ""); added++; }
    }
    const dest = join(sourceDir, "reviewed.json");
    if (added) await Bun.write(dest, JSON.stringify(store, null, 2) + "\n");
    else if (mirror.storeRaw !== null) await Bun.write(dest, mirror.storeRaw);
    else rmSync(dest, { force: true });
  }

  async function buildSite() {
    const out = join(cfg.dir, `site-${++mirror.builds}`);
    const env = { ...process.env, F2W_REVIEW_ACTIONS: "1" };
    for (const k of ["GITHUB_CLIENT_SECRET", "SESSION_SECRET", "GITHUB_TOKEN"]) delete env[k];
    const proc = Bun.spawn([process.execPath, cfg.generator, sourceDir, "--review", "--hide-commit-info", ...cfg.buildArgs, "--out", out], { env, stdout: "pipe", stderr: "pipe" });
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text(), new Response(proc.stdout).text()]);
    if (code !== 0) {
      rmSync(out, { recursive: true, force: true });
      mirror.buildError = err.trim().split("\n").slice(-5).join("\n") || `generator exited with ${code}`;
      throw new Error(`build failed: ${mirror.buildError}`);
    }
    const old = mirror.site;
    mirror.site = out; mirror.buildError = "";
    if (old) rmSync(old, { recursive: true, force: true });
    cfg.log(`built ${REVIEW_BRANCH} @ ${mirror.head.slice(0, 7)}`);
  }

  // A refresh waiting its turn already covers anyone who asks meanwhile, so quick marks in a row
  // cost one rebuild rather than one each.
  let queued: Promise<void> | null = null;
  function refresh(token: string, { force = false } = {}) {
    if (!force && mirror.site && Date.now() - mirror.checkedAt < (cfg.refreshMs ?? REFRESH_MS)) return Promise.resolve();
    if (queued) return queued;
    mirror.checkedAt = Date.now();
    const run = serial(async () => { queued = null; await syncMirror(token); }).catch((e) => { mirror.checkedAt = 0; throw e; });
    queued = run;
    return run;
  }

  // --- who may review
  async function authorize(token: string, login: string): Promise<string | null> {
    const perm = await gh(token, "GET", `/repos/${cfg.repo}/collaborators/${encodeURIComponent(login)}/permission`);
    const role = perm.status === 200 ? String(perm.data.role_name || perm.data.permission) : "none";
    if (!["admin", "maintain", "write"].includes(role) && !["admin", "write"].includes(perm.data?.permission)) return `reviewing needs write access to ${cfg.repo}`;
    if (cfg.org) {
      const mem = await gh(token, "GET", `/user/memberships/orgs/${encodeURIComponent(cfg.org)}`);
      if (mem.status !== 200 || mem.data?.state !== "active") return `reviewing is open to members of ${cfg.org}`;
    }
    return null;
  }
  const refusal = (login: string, why: string) => plainPage("You can't review these docs", `<p>You are signed in to GitHub as <strong>@${escHtml(login)}</strong>, but ${escHtml(why)}.</p><p>Ask a maintainer of ${escHtml(cfg.repo)} for access, then <a href="/auth/login">sign in again</a>.</p>`, 403, { "set-cookie": `${SESSION_COOKIE}=; ${cookieFlags}; Max-Age=0` });

  const origin = (req: Request) => cfg.publicUrl || new URL(req.url).origin;
  const sessionCookie = (s: Session) => `${SESSION_COOKIE}=${cookieJar.seal(s)}; ${cookieFlags}; Max-Age=${SESSION_HOURS * 3600}`;
  const safeNext = (n: string | null) => (n && n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/\\") ? n : "/");

  async function login(req: Request) {
    const url = new URL(req.url);
    const state = b64url(randomBytes(24));
    const next = safeNext(url.searchParams.get("next"));
    const scope = [cfg.privateRepo ? "repo" : "public_repo", ...(cfg.org ? ["read:org"] : [])].join(" ");
    const to = new URL(cfg.githubWeb + "/login/oauth/authorize");
    to.searchParams.set("client_id", cfg.clientId);
    to.searchParams.set("redirect_uri", origin(req) + "/auth/callback");
    to.searchParams.set("scope", scope);
    to.searchParams.set("state", state);
    to.searchParams.set("allow_signup", "false");
    return new Response(null, { status: 302, headers: { location: to.toString(), "set-cookie": `${OAUTH_COOKIE}=${cookieJar.seal({ s: state, n: next, e: Date.now() + 10 * 60 * 1000 })}; ${cookieFlags}; Max-Age=600`, "cache-control": "no-store" } });
  }

  async function callback(req: Request) {
    const url = new URL(req.url);
    const pending = cookieJar.open<{ s: string; n: string; e: number }>(cookies(req)[OAUTH_COOKIE]);
    const clear = `${OAUTH_COOKIE}=; ${cookieFlags}; Max-Age=0`;
    if (!pending || !same(url.searchParams.get("state") || "", pending.s)) return plainPage("Sign-in expired", `<p>That sign-in link was not started here or has expired. <a href="/auth/login">Sign in again</a>.</p>`, 400, { "set-cookie": clear });
    const code = url.searchParams.get("code");
    if (!code) return plainPage("Sign-in cancelled", `<p><a href="/auth/login">Sign in with GitHub</a> to review.</p>`, 400, { "set-cookie": clear });
    const res = await fetch(cfg.githubWeb + "/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "folder2website-review-server" },
      body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: origin(req) + "/auth/callback" }),
    });
    const tok = await res.json().catch(() => ({}));
    if (!tok.access_token) return plainPage("Sign-in failed", `<p>GitHub did not accept the sign-in (${escHtml(tok.error || String(res.status))}). <a href="/auth/login">Try again</a>.</p>`, 400, { "set-cookie": clear });
    const me = await gh(tok.access_token, "GET", "/user");
    if (me.status !== 200) return plainPage("Sign-in failed", `<p>Could not read your GitHub profile. <a href="/auth/login">Try again</a>.</p>`, 502, { "set-cookie": clear });
    const why = await authorize(tok.access_token, me.data.login);
    if (why) { cfg.log(`refused @${me.data.login}: ${why}`); return refusal(me.data.login, why); }
    cfg.log(`signed in @${me.data.login}`);
    const s: Session = { t: tok.access_token, l: me.data.login, n: me.data.name || me.data.login, c: b64url(randomBytes(24)), e: Date.now() + SESSION_HOURS * 3600 * 1000, v: Date.now() };
    const headers = new Headers({ location: pending.n, "cache-control": "no-store" });
    headers.append("set-cookie", clear);
    headers.append("set-cookie", sessionCookie(s));
    return new Response(null, { status: 302, headers });
  }

  // --- marking a page reviewed
  async function markPage(req: Request, s: Session) {
    const wantsJson = (req.headers.get("accept") || "").includes("application/json");
    const answer = (status: number, error: string, back = "/") => wantsJson
      ? Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store" } })
      : plainPage(status === 409 ? "Page changed" : "Could not mark the page", `<p>${escHtml(error)}</p><p><a href="${escHtml(back)}">Back to the page</a></p>`, status);
    const type = req.headers.get("content-type") || "";
    const form: Record<string, string> = type.includes("application/json") ? await req.json().catch(() => ({}))
      : Object.fromEntries(new URLSearchParams(await req.text()));
    const back = safeNext(form.back || null);
    // CSRF: a cross-site form can make the browser send the session cookie (SameSite=Lax still
    // allows a top-level POST in some browsers), but it cannot read the per-session token.
    const sent = req.headers.get("x-csrf-token") || form.csrf || "";
    if (!sent || !same(sent, s.c)) return answer(403, "This page is out of date. Reload it and tap Mark reviewed again.", back);
    const from = req.headers.get("origin");
    if (from && from !== origin(req) && from !== new URL(req.url).origin) return answer(403, "This request did not come from the review site.", back);

    if (!mirror.head) await refresh(s.t);
    const file = posix.normalize(String(form.file || ""));
    if (!file.endsWith(".md") || file.startsWith("/") || file.startsWith("..") || !mirror.md.has(file)) return answer(400, "That is not a page of these docs.", back);
    if (!/^sha256:[0-9a-f]{64}$/.test(String(form.hash || ""))) return answer(400, "The page fingerprint is missing. Reload the page and try again.", back);

    const why = await authorize(s.t, s.l);
    if (why) return answer(403, `@${s.l} can no longer review: ${why}.`, back);

    let result: { status: string };
    try {
      result = await serial(async () => {
        await ensureBranch(s.t);
        await mergeBase(s.t);
        const repoPath = prefix + file;
        const cur = await gh(s.t, "GET", `/repos/${cfg.repo}/contents/${encPath(repoPath)}?ref=${encodeURIComponent(REVIEW_BRANCH)}`);
        if (cur.status !== 200) throw new GitHubError(cur.status === 404 ? 409 : cur.status, cur.status === 404 ? "This page no longer exists." : `could not read ${repoPath}`);
        const raw = Buffer.from(cur.data.content, "base64").toString("utf8");
        const fm = parseFrontMatter(raw).data;
        if (fingerprint(raw) !== form.hash) throw new GitHubError(409, "This page changed since you opened it. Reload it to review the new version.");
        const today = new Date().toISOString().slice(0, 10);
        const status = (by: string, at: string) => reviewNote({ state: "reviewed", by, at, ...(fm.generated_by ? { generatedBy: fm.generated_by } : {}) });
        if (fm.review_hash === form.hash) return { status: status(fm.reviewed_by || s.n, fm.reviewed_at || today) };
        const updated = updateFrontMatter(raw, { reviewed_by: s.n, reviewed_at: today, review_hash: form.hash });
        const put = await gh(s.t, "PUT", `/repos/${cfg.repo}/contents/${encPath(repoPath)}`, {
          message: `docs(review): mark ${file} reviewed`,
          content: Buffer.from(updated, "utf8").toString("base64"),
          sha: cur.data.sha,
          branch: REVIEW_BRANCH,
        });
        if (put.status === 409) throw new GitHubError(409, "Someone else changed this page a moment ago. Reload it and try again.");
        if (put.status !== 200 && put.status !== 201) throw new GitHubError(put.status, `GitHub refused the commit: ${put.data?.message ?? put.status}`);
        await upsertPull(s.t, `- \`${file}\` reviewed by ${s.n} on ${today}`);
        cfg.log(`@${s.l} marked ${file} reviewed`);
        return { status: status(s.n, today) };
      });
    } catch (e: any) {
      const status = e instanceof GitHubError ? (e.status === 409 ? 409 : 502) : 500;
      return answer(status, e.message, back);
    }
    const rebuilt = refresh(s.t, { force: true }).catch((e) => cfg.log(`refresh after mark failed: ${e.message}`));
    if (wantsJson) return Response.json({ ok: true, status: result.status }, { headers: { "cache-control": "no-store" } });
    await rebuilt;
    return new Response(null, { status: 303, headers: { location: back, "cache-control": "no-store" } });
  }

  async function upsertPull(token: string, line: string) {
    const list = await gh(token, "GET", `/repos/${cfg.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${REVIEW_BRANCH}`)}&base=${encodeURIComponent(cfg.base)}`);
    const open = list.status === 200 ? list.data[0] : undefined;
    if (open) {
      if ((open.body || "").includes(line)) return;
      const r = await gh(token, "PATCH", `/repos/${cfg.repo}/pulls/${open.number}`, { body: `${(open.body || "").trimEnd()}\n${line}` });
      if (r.status !== 200) throw new GitHubError(r.status, `could not update the review pull request: ${r.data?.message ?? r.status}`);
      return;
    }
    const r = await gh(token, "POST", `/repos/${cfg.repo}/pulls`, { title: PR_TITLE, head: REVIEW_BRANCH, base: cfg.base, body: `Pages marked reviewed in the staff review server.\n\n${line}` });
    if (r.status !== 201) throw new GitHubError(r.status, `could not open the review pull request: ${r.data?.message ?? r.status}`);
  }

  // --- serving the staff view
  function staffHtml(html: string, s: Session, pagePath: string) {
    const form = (file: string, hash: string) => `<form class="review-mark" method="post" action="/__review/mark">
<input type="hidden" name="csrf" value="${escHtml(s.c)}"><input type="hidden" name="file" value="${escHtml(file)}"><input type="hidden" name="hash" value="${escHtml(hash)}"><input type="hidden" name="back" value="${escHtml(pagePath)}">
<button type="submit">Mark reviewed</button><span class="rm-msg" role="status"></span></form>`;
    let out = html.replace(/<!--f2w:mark file="([^"]*)" hash="(sha256:[0-9a-f]{64})"-->/g, (_, f, h) => form(decodeURIComponent(f), h));
    out = out.replace("</head>", MARK_CSS + "</head>");
    out = out.replace(/(<footer class="meta">)/, `$1<div class="meta-line">Staff review · signed in as ${escHtml(s.n)} · <a href="/auth/logout">Sign out</a></div>`);
    return out.replace("</body>", MARK_JS + "</body>");
  }

  async function serveSite(req: Request, s: Session) {
    try { await refresh(s.t); }
    catch (e: any) {
      if (!mirror.site) return plainPage("The docs are not ready", `<p>${escHtml(e.message)}</p><p><a href="">Try again</a></p>`, 503);
      cfg.log(`refresh failed, serving the last build: ${e.message}`);
    }
    const url = new URL(req.url);
    let rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (!rel || rel.endsWith("/")) rel += "index.html";
    const file = safeJoin(mirror.site, rel);
    if (!file || !existsSync(file) || !statSync(file).isFile()) return plainPage("Not found", `<p><a href="/">Back to the docs</a></p>`, 404);
    const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin" };
    if (rel.endsWith(".html")) return new Response(staffHtml(await Bun.file(file).text(), s, url.pathname), { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
    return new Response(Bun.file(file), { headers });
  }

  const server = Bun.serve({
    port: cfg.port,
    async fetch(req) {
      const url = new URL(req.url);
      try {
        if (url.pathname === "/healthz") return new Response("ok");
        if (url.pathname === "/auth/login") return await login(req);
        if (url.pathname === "/auth/callback") return await callback(req);
        if (url.pathname === "/auth/logout") return plainPage("Signed out", `<p><a href="/auth/login">Sign in again</a></p>`, 200, { "set-cookie": `${SESSION_COOKIE}=; ${cookieFlags}; Max-Age=0` });

        let s = cookieJar.open<Session>(cookies(req)[SESSION_COOKIE]);
        if (!s) {
          if (req.method !== "GET" && req.method !== "HEAD") return plainPage("Signed out", `<p><a href="/auth/login">Sign in with GitHub</a> to review.</p>`, 401);
          return new Response(null, { status: 302, headers: { location: `/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`, "cache-control": "no-store" } });
        }
        let renewed: string | null = null;
        if (Date.now() - s.v > RECHECK_MS) {
          const why = await authorize(s.t, s.l);
          if (why) return refusal(s.l, why);
          s = { ...s, v: Date.now() };
          renewed = sessionCookie(s);
        }
        const res = url.pathname === "/__review/mark" && req.method === "POST" ? await markPage(req, s)
          : req.method === "GET" || req.method === "HEAD" ? await serveSite(req, s)
          : new Response("method not allowed", { status: 405 });
        if (renewed) res.headers.append("set-cookie", renewed);
        return res;
      } catch (e: any) {
        cfg.log(`error on ${req.method} ${url.pathname}: ${e.message}`);
        return plainPage("Something went wrong", `<p>${escHtml(e.message)}</p>`, 500);
      }
    },
  });
  cfg.log(`staff review server: ${server.url} (${cfg.repo}, ${REVIEW_BRANCH} → ${cfg.base}${cfg.path ? `, ${cfg.path}/` : ""})`);
  return {
    url: server.url.origin,
    stop: () => { server.stop(true); },
    get site() { return mirror.site; },
  };
}

// Resolve a path inside a folder, or null when it would leave it.
function safeJoin(root: string, rel: string) {
  const full = resolve(root, rel);
  return full === root || full.startsWith(root + sep) ? full : null;
}

export async function runFromCli({ dir, port, argv }: { dir: string; port: number; argv: string[] }) {
  // The generator options that shape the staff view pass through to each build.
  const valued = new Set(["--entry", "--manifest", "--lint-config"]);
  const plain = new Set(["--hide-generator-attribution", "--hide-footer-actions", "--hide-related-pages", "--hide-commit-info", "--hide-sidebar"]);
  const buildArgs: string[] = [];
  argv.forEach((a, i) => {
    if (plain.has(a)) buildArgs.push(a);
    if (valued.has(a) && argv[i + 1]) buildArgs.push(a, argv[i + 1]);
  });
  let cfg: ReviewServerConfig;
  try { cfg = configFromEnv(process.env, { dir, port, buildArgs }); }
  catch (e: any) { console.error(e.message); process.exit(1); }
  mkdirSync(cfg.dir, { recursive: true });
  for (const f of readdirSync(cfg.dir)) if (/^site-\d+$/.test(f)) rmSync(join(cfg.dir, f), { recursive: true, force: true });
  await startReviewServer(cfg);
}
