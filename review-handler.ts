// Staff review as one portable fetch(request, env) handler: the Cloudflare Worker in worker.ts
// and the Bun preview in review-server.ts both call it. Only Web-standard APIs (fetch, Request,
// Response, crypto.subtle), no filesystem, so the same code runs in either place.
//
// The reader site and the staff site are built ahead of time (review-build.ts) and served from
// env.ASSETS: the reader at /, open to anyone, the staff copy under the mount (/_review by
// default, review.mount in manifest.json) behind GitHub sign-in. A person with write access to the docs repo taps Mark reviewed;
// the mark is a commit on docs-review/marks made with their own token, gathered in one pull
// request into the base branch, and the next build shows it.
import { parseFrontMatter, updateFrontMatter } from "./frontmatter.ts";
import { DEFAULT_MOUNT, fingerprintAsync, normalizeMount, reviewNote, reviewStrings } from "./review-core.ts";

export const REVIEW_BRANCH = "docs-review/marks";
export const PR_TITLE = "docs: review marks";
const SESSION_COOKIE = "f2w_session";
const OAUTH_COOKIE = "f2w_oauth";
const SESSION_HOURS = 8;
// Access is checked at sign-in and again at least this often, so removing someone from the repo
// or the org locks them out within minutes rather than when their session ends.
const RECHECK_MS = 10 * 60 * 1000;

export type Assets = { fetch(request: Request): Promise<Response> };
export type ReviewEnv = {
  ASSETS: Assets;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  F2W_REVIEW_REPO?: string;
  F2W_REVIEW_BASE?: string;
  F2W_REVIEW_PATH?: string;
  F2W_REVIEW_ORG?: string;
  F2W_REVIEW_PRIVATE?: string;
  F2W_REVIEW_URL?: string;
  F2W_REVIEW_MOUNT?: string;
  F2W_GITHUB_API?: string;
  F2W_GITHUB_WEB?: string;
  F2W_INSECURE_COOKIES?: string;
  F2W_LOG?: (msg: string) => void;
};

export type ReviewConfig = {
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  repo: string;
  base: string;
  path: string;
  org?: string;
  privateRepo: boolean;
  publicUrl?: string;
  mount: string; // "" when the whole host is the staff site
  githubApi: string;
  githubWeb: string;
  secureCookies: boolean;
};

// Where the staff site lives: F2W_REVIEW_MOUNT, which review-build.ts writes from the manifest's
// review.mount ("/_review" by default). "/" puts review on a hostname of its own, with no reader
// site beside it.
export const mountOf = (env: Pick<ReviewEnv, "F2W_REVIEW_MOUNT">) => normalizeMount(env.F2W_REVIEW_MOUNT ?? DEFAULT_MOUNT);

export function configFromEnv(env: Omit<ReviewEnv, "ASSETS">): ReviewConfig {
  const missing = (["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "SESSION_SECRET", "F2W_REVIEW_REPO"] as const).filter((k) => !env[k]);
  if (missing.length) throw new Error(`staff review needs ${missing.join(", ")} (see "Serverless staff review" in the folder2website README)`);
  if (env.SESSION_SECRET!.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters (try: openssl rand -hex 32)");
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.F2W_REVIEW_REPO!)) throw new Error("F2W_REVIEW_REPO must look like owner/name");
  return {
    clientId: env.GITHUB_CLIENT_ID!, clientSecret: env.GITHUB_CLIENT_SECRET!, sessionSecret: env.SESSION_SECRET!,
    repo: env.F2W_REVIEW_REPO!, base: env.F2W_REVIEW_BASE || "main",
    path: (env.F2W_REVIEW_PATH || "").replace(/^\/+|\/+$/g, "").replace(/^\.$/, ""),
    org: env.F2W_REVIEW_ORG || undefined,
    // A public docs repo only needs public_repo, which leaves the reviewer's private repos out of
    // reach of the token the session holds. Private repos need the full repo scope.
    privateRepo: env.F2W_REVIEW_PRIVATE === "1",
    publicUrl: env.F2W_REVIEW_URL?.replace(/\/$/, "") || undefined,
    mount: mountOf(env),
    githubApi: (env.F2W_GITHUB_API || "https://api.github.com").replace(/\/$/, ""),
    githubWeb: (env.F2W_GITHUB_WEB || "https://github.com").replace(/\/$/, ""),
    // Browsers keep Secure cookies on http://localhost too, so only a plain-http deployment
    // somewhere other than localhost would need this off.
    secureCookies: env.F2W_INSECURE_COOKIES !== "1",
  };
}

// --- bytes and base64 without Buffer
const enc = new TextEncoder(), dec = new TextDecoder();
function bytesToB64(u: Uint8Array) {
  let bin = "";
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64ToBytes(s: string) {
  const bin = atob(s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/"));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const b64url = (u: Uint8Array) => bytesToB64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(24)));

// --- sealed cookies: AES-256-GCM, so a cookie can be neither read nor altered without SESSION_SECRET.
type Session = { t: string; l: string; n: string; c: string; e: number; v: number };
// Keys are cached as values, not promises: a Worker must not await work started by another request.
const keyCache = new Map<string, CryptoKey>();
async function sealKey(secret: string) {
  let key = keyCache.get(secret);
  if (!key) {
    const raw = await crypto.subtle.digest("SHA-256", enc.encode("folder2website review session\0" + secret));
    key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    keyCache.set(secret, key);
  }
  return key;
}
async function seal(secret: string, obj: object) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealKey(secret), enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return b64url(out);
}
async function unseal<T extends { e: number }>(secret: string, s?: string): Promise<T | null> {
  if (!s) return null;
  try {
    const raw = b64ToBytes(s);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, await sealKey(secret), raw.subarray(12));
    const obj = JSON.parse(dec.decode(pt));
    return obj && typeof obj.e === "number" && obj.e > Date.now() ? obj : null;
  } catch { return null; }
}
// Constant time for equal lengths, so a guessed token leaks nothing through timing.
function same(a: string, b: string) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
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
function github(cfg: ReviewConfig) {
  return async function gh(token: string, method: string, path: string, body?: any): Promise<{ status: number; data: any }> {
    const res = await fetch(cfg.githubApi + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "folder2website-review",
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
// Progressive enhancement: with JavaScript the page updates in place from the endpoint's answer;
// without it the form posts and a short page confirms the mark.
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

const NO_STORE = { "cache-control": "no-store" };

export async function handle(request: Request, env: ReviewEnv): Promise<Response> {
  const url = new URL(request.url);
  const mount = mountOf(env);
  const log = env.F2W_LOG ?? ((m: string) => console.log(m));
  const inStaff = !mount || url.pathname === mount || url.pathname.startsWith(mount + "/");
  // The reader site: published pages with the quiet status line, no sign-in.
  if (!inStaff) return env.ASSETS.fetch(request);
  if (url.pathname === mount) return new Response(null, { status: 302, headers: { location: mount + "/" + url.search, ...NO_STORE } });

  let cfg: ReviewConfig;
  try { cfg = configFromEnv(env); }
  catch (e: any) { log(`staff review is not configured: ${e.message}`); return plainPage("Staff review is not set up", `<p>${escHtml(e.message)}</p>`, 503); }
  try {
    return await staff(request, url, cfg, env, log);
  } catch (e: any) {
    log(`error on ${request.method} ${url.pathname}: ${e.message}`);
    return plainPage("Something went wrong", `<p>${escHtml(e.message)}</p>`, 500);
  }
}

async function staff(req: Request, url: URL, cfg: ReviewConfig, env: ReviewEnv, log: (m: string) => void): Promise<Response> {
  const gh = github(cfg);
  const M = cfg.mount;
  const [owner] = cfg.repo.split("/");
  const prefix = cfg.path ? cfg.path + "/" : "";
  const cookieFlags = `Path=${M || "/"}; HttpOnly; SameSite=Lax${cfg.secureCookies ? "; Secure" : ""}`;
  const origin = () => cfg.publicUrl || url.origin;
  const callbackUrl = () => origin() + M + "/auth/callback";
  const sessionCookie = async (s: Session) => `${SESSION_COOKIE}=${await seal(cfg.sessionSecret, s)}; ${cookieFlags}; Max-Age=${SESSION_HOURS * 3600}`;
  const home = M + "/";
  const safeNext = (n: string | null) => (n && n.startsWith(home) && !n.startsWith("//") && !n.includes("\\") ? n : home);
  const loginLink = `${M}/auth/login`;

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
  const refusal = (login: string, why: string) => plainPage("You can't review these docs", `<p>You are signed in to GitHub as <strong>@${escHtml(login)}</strong>, but ${escHtml(why)}.</p><p>Ask a maintainer of ${escHtml(cfg.repo)} for access, then <a href="${loginLink}">sign in again</a>.</p>`, 403, { "set-cookie": `${SESSION_COOKIE}=; ${cookieFlags}; Max-Age=0` });

  async function login() {
    const state = randomToken();
    const next = safeNext(url.searchParams.get("next"));
    const scope = [cfg.privateRepo ? "repo" : "public_repo", ...(cfg.org ? ["read:org"] : [])].join(" ");
    const to = new URL(cfg.githubWeb + "/login/oauth/authorize");
    to.searchParams.set("client_id", cfg.clientId);
    to.searchParams.set("redirect_uri", callbackUrl());
    to.searchParams.set("scope", scope);
    to.searchParams.set("state", state);
    to.searchParams.set("allow_signup", "false");
    const pending = await seal(cfg.sessionSecret, { s: state, n: next, e: Date.now() + 10 * 60 * 1000 });
    return new Response(null, { status: 302, headers: { location: to.toString(), "set-cookie": `${OAUTH_COOKIE}=${pending}; ${cookieFlags}; Max-Age=600`, ...NO_STORE } });
  }

  async function callback() {
    const pending = await unseal<{ s: string; n: string; e: number }>(cfg.sessionSecret, cookies(req)[OAUTH_COOKIE]);
    const clear = `${OAUTH_COOKIE}=; ${cookieFlags}; Max-Age=0`;
    if (!pending || !same(url.searchParams.get("state") || "", pending.s)) return plainPage("Sign-in expired", `<p>That sign-in link was not started here or has expired. <a href="${loginLink}">Sign in again</a>.</p>`, 400, { "set-cookie": clear });
    const code = url.searchParams.get("code");
    if (!code) return plainPage("Sign-in cancelled", `<p><a href="${loginLink}">Sign in with GitHub</a> to review.</p>`, 400, { "set-cookie": clear });
    const res = await fetch(cfg.githubWeb + "/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": "folder2website-review" },
      body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: callbackUrl() }),
    });
    const tok: any = await res.json().catch(() => ({}));
    if (!tok.access_token) return plainPage("Sign-in failed", `<p>GitHub did not accept the sign-in (${escHtml(tok.error || String(res.status))}). <a href="${loginLink}">Try again</a>.</p>`, 400, { "set-cookie": clear });
    const me = await gh(tok.access_token, "GET", "/user");
    if (me.status !== 200) return plainPage("Sign-in failed", `<p>Could not read your GitHub profile. <a href="${loginLink}">Try again</a>.</p>`, 502, { "set-cookie": clear });
    const why = await authorize(tok.access_token, me.data.login);
    if (why) { log(`refused @${me.data.login}: ${why}`); return refusal(me.data.login, why); }
    log(`signed in @${me.data.login}`);
    const s: Session = { t: tok.access_token, l: me.data.login, n: me.data.name || me.data.login, c: randomToken(), e: Date.now() + SESSION_HOURS * 3600 * 1000, v: Date.now() };
    const headers = new Headers({ location: safeNext(pending.n), ...NO_STORE });
    headers.append("set-cookie", clear);
    headers.append("set-cookie", await sessionCookie(s));
    return new Response(null, { status: 302, headers });
  }

  async function ensureBranch(token: string) {
    const ref = await gh(token, "GET", `/repos/${cfg.repo}/git/ref/heads/${encPath(REVIEW_BRANCH)}`);
    if (ref.status === 200) return;
    if (ref.status !== 404) throw new GitHubError(ref.status, `could not read ${REVIEW_BRANCH}: ${ref.data?.message ?? ref.status}`);
    const baseRef = await gh(token, "GET", `/repos/${cfg.repo}/git/ref/heads/${encPath(cfg.base)}`);
    if (baseRef.status !== 200) throw new GitHubError(baseRef.status, `base branch ${cfg.base} not found`);
    const made = await gh(token, "POST", `/repos/${cfg.repo}/git/refs`, { ref: `refs/heads/${REVIEW_BRANCH}`, sha: baseRef.data.object.sha });
    if (made.status !== 201 && made.status !== 422) throw new GitHubError(made.status, `could not create ${REVIEW_BRANCH}: ${made.data?.message ?? made.status}`);
    log(`created ${REVIEW_BRANCH} from ${cfg.base}`);
  }
  // Reviewers read what is on the base branch (the staff build merges it the same way), so bring
  // it into the review branch before checking the page.
  async function mergeBase(token: string) {
    const r = await gh(token, "POST", `/repos/${cfg.repo}/merges`, { base: REVIEW_BRANCH, head: cfg.base, commit_message: `Merge ${cfg.base} into ${REVIEW_BRANCH}` });
    if (r.status === 201 || r.status === 204) return;
    if (r.status === 409) throw new GitHubError(409, `${REVIEW_BRANCH} has a merge conflict with ${cfg.base}. Someone needs to resolve it on GitHub before more pages can be marked.`);
    throw new GitHubError(r.status, `could not merge ${cfg.base} into ${REVIEW_BRANCH}: ${r.data?.message ?? r.status}`);
  }

  async function upsertPull(token: string, line: string) {
    const find = async () => {
      const list = await gh(token, "GET", `/repos/${cfg.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${REVIEW_BRANCH}`)}&base=${encodeURIComponent(cfg.base)}`);
      return list.status === 200 ? list.data[0] : undefined;
    };
    const append = async (open: any) => {
      if ((open.body || "").includes(line)) return;
      const r = await gh(token, "PATCH", `/repos/${cfg.repo}/pulls/${open.number}`, { body: `${(open.body || "").trimEnd()}\n${line}` });
      if (r.status !== 200) throw new GitHubError(r.status, `could not update the review pull request: ${r.data?.message ?? r.status}`);
    };
    const open = await find();
    if (open) return append(open);
    const r = await gh(token, "POST", `/repos/${cfg.repo}/pulls`, { title: PR_TITLE, head: REVIEW_BRANCH, base: cfg.base, body: `Pages marked reviewed in staff review.\n\n${line}` });
    if (r.status === 201) return;
    // Two first marks at the same moment: the other one opened it, so add to that one.
    const raced = r.status === 422 ? await find() : undefined;
    if (raced) return append(raced);
    throw new GitHubError(r.status, `could not open the review pull request: ${r.data?.message ?? r.status}`);
  }

  // --- marking a page reviewed
  async function markPage(s: Session) {
    const wantsJson = (req.headers.get("accept") || "").includes("application/json");
    const answer = (status: number, error: string, back = home) => wantsJson
      ? Response.json({ ok: false, error }, { status, headers: NO_STORE })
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
    if (from && from !== origin() && from !== url.origin) return answer(403, "This request did not come from the review site.", back);

    const file = String(form.file || "");
    if (!file.endsWith(".md") || file.startsWith("/") || file.includes("\\") || file.split("/").some((p) => p === "" || p === "." || p === "..")) return answer(400, "That is not a page of these docs.", back);
    if (!/^sha256:[0-9a-f]{64}$/.test(String(form.hash || ""))) return answer(400, "The page fingerprint is missing. Reload the page and try again.", back);
    // A translation names its source page, which must be the same path without the language.
    const source = form.source ? String(form.source) : "";
    const lang = String(form.lang || "");
    if (source) {
      if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) || source.toLowerCase().replace(/\.md$/, `.${lang.toLowerCase()}.md`) !== file.toLowerCase() || source === file) return answer(400, "That is not a translation of a page of these docs.", back);
      if (!/^sha256:[0-9a-f]{64}$/.test(String(form.source_hash || ""))) return answer(400, "The source page fingerprint is missing. Reload the page and try again.", back);
    }

    const why = await authorize(s.t, s.l);
    if (why) return answer(403, `@${s.l} can no longer review: ${why}.`, back);

    let status: string;
    try {
      await ensureBranch(s.t);
      await mergeBase(s.t);
      const repoPath = prefix + file;
      // The page as it is on the review branch now, not as it was built: if it changed since the
      // reviewer opened it, they have not seen the new text.
      const cur = await gh(s.t, "GET", `/repos/${cfg.repo}/contents/${encPath(repoPath)}?ref=${encodeURIComponent(REVIEW_BRANCH)}`);
      if (cur.status === 404) throw new GitHubError(400, "That is not a page of these docs.");
      if (cur.status !== 200 || typeof cur.data?.content !== "string") throw new GitHubError(cur.status, `could not read ${repoPath}`);
      const raw = dec.decode(b64ToBytes(cur.data.content));
      const fm = parseFrontMatter(raw).data;
      if ((await fingerprintAsync(raw)) !== form.hash) throw new GitHubError(409, "This page changed since you opened it. Reload it to review the new version.");
      // The reviewer compared the translation with the source page as built; if that page moved on
      // since, they have not seen what it says now.
      if (source) {
        const src = await gh(s.t, "GET", `/repos/${cfg.repo}/contents/${encPath(prefix + source)}?ref=${encodeURIComponent(REVIEW_BRANCH)}`);
        if (src.status === 404) throw new GitHubError(400, "The page this translates is gone, so the translation cannot be marked against it.");
        if (src.status !== 200 || typeof src.data?.content !== "string") throw new GitHubError(src.status, `could not read ${prefix + source}`);
        if ((await fingerprintAsync(dec.decode(b64ToBytes(src.data.content)))) !== form.source_hash) throw new GitHubError(409, "The page this translates changed since you opened it. Reload to see what changed, then review again.");
      }
      const today = new Date().toISOString().slice(0, 10);
      // Built-in strings for the page's language; a manifest's own i18n.strings show after the next build.
      const note = (by: string, at: string) => reviewNote({ state: "reviewed", by, at, ...(fm.generated_by ? { generatedBy: fm.generated_by } : {}) }, reviewStrings(lang || "en"));
      if (fm.review_hash === form.hash && (!source || fm.source_hash === form.source_hash)) {
        // Marked already (a second tap before the site rebuilt): nothing new to commit.
        status = note(fm.reviewed_by || s.n, fm.reviewed_at || today);
      } else {
        const updated = updateFrontMatter(raw, { reviewed_by: s.n, reviewed_at: today, review_hash: form.hash, ...(source ? { source_hash: form.source_hash } : {}) });
        const put = await gh(s.t, "PUT", `/repos/${cfg.repo}/contents/${encPath(repoPath)}`, {
          message: `docs(review): mark ${file} reviewed`,
          content: bytesToB64(enc.encode(updated)),
          sha: cur.data.sha,
          branch: REVIEW_BRANCH,
        });
        if (put.status === 409) throw new GitHubError(409, "Someone else changed this page a moment ago. Reload it and try again.");
        if (put.status !== 200 && put.status !== 201) throw new GitHubError(put.status, `GitHub refused the commit: ${put.data?.message ?? put.status}`);
        await upsertPull(s.t, `- \`${file}\` reviewed by ${s.n} on ${today}`);
        log(`@${s.l} marked ${file} reviewed`);
        status = note(s.n, today);
      }
    } catch (e: any) {
      const code = e instanceof GitHubError ? (e.status === 409 || e.status === 400 ? e.status : 502) : 500;
      return answer(code, e.message, back);
    }
    if (wantsJson) return Response.json({ ok: true, status }, { headers: NO_STORE });
    return plainPage("Marked reviewed", `<p>${escHtml(status)}.</p><p>The docs show it after the next build, in a minute or two. <a href="${escHtml(back)}">Back to the page</a></p>`);
  }

  // --- serving the staff copy from the prebuilt assets
  function staffHtml(html: string, s: Session, pagePath: string) {
    const hidden = (n: string, v: string) => `<input type="hidden" name="${n}" value="${escHtml(v)}">`;
    const form = (file: string, hash: string, extra: Record<string, string>) => `<form class="review-mark" method="post" action="${M}/__review/mark">
${hidden("csrf", s.c)}${hidden("file", file)}${hidden("hash", hash)}${Object.entries(extra).map(([k, v]) => hidden(k, v)).join("")}${hidden("back", pagePath)}
<button type="submit">Mark reviewed</button><span class="rm-msg" role="status"></span></form>`;
    let out = html.replace(/<!--f2w:mark file="([^"]*)" hash="(sha256:[0-9a-f]{64})"((?: (?:lang|source|source_hash)="[^"]*")*)-->/g, (_, f, h, rest) => {
      const extra: Record<string, string> = {};
      for (const m of String(rest).matchAll(/ (lang|source|source_hash)="([^"]*)"/g)) extra[m[1]] = decodeURIComponent(m[2]);
      return form(decodeURIComponent(f), h, extra);
    });
    out = out.replace("</head>", MARK_CSS + "</head>");
    out = out.replace(/(<footer class="meta">)/, `$1<div class="meta-line">Staff review · signed in as ${escHtml(s.n)} · <a href="${M}/auth/logout">Sign out</a></div>`);
    return out.replace("</body>", MARK_JS + "</body>");
  }

  async function serveStaff(s: Session) {
    let path = url.pathname;
    if (path.endsWith("/")) path += "index.html";
    const res = await env.ASSETS.fetch(new Request(new URL(path, url.origin), { method: req.method === "HEAD" ? "HEAD" : "GET" }));
    const headers = new Headers(res.headers);
    headers.set("cache-control", "private, no-store");
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "same-origin");
    if (res.status === 404) return plainPage("Not found", `<p><a href="${home}">Back to the docs</a></p>`, 404);
    if (!res.ok || !(res.headers.get("content-type") || "").includes("text/html")) return new Response(res.body, { status: res.status, headers });
    headers.delete("content-length"); headers.delete("etag");
    return new Response(staffHtml(await res.text(), s, url.pathname), { status: res.status, headers });
  }

  const route = url.pathname.slice(M.length);
  if (route === "/healthz") return new Response("ok", { headers: NO_STORE });
  if (route === "/auth/login") return login();
  if (route === "/auth/callback") return callback();
  if (route === "/auth/logout") return plainPage("Signed out", `<p><a href="${loginLink}">Sign in again</a></p>`, 200, { "set-cookie": `${SESSION_COOKIE}=; ${cookieFlags}; Max-Age=0` });

  let s = await unseal<Session>(cfg.sessionSecret, cookies(req)[SESSION_COOKIE]);
  if (!s) {
    if (req.method !== "GET" && req.method !== "HEAD") return plainPage("Signed out", `<p><a href="${loginLink}">Sign in with GitHub</a> to review.</p>`, 401);
    return new Response(null, { status: 302, headers: { location: `${loginLink}?next=${encodeURIComponent(url.pathname + url.search)}`, ...NO_STORE } });
  }
  let renewed: string | null = null;
  if (Date.now() - s.v > RECHECK_MS) {
    const why = await authorize(s.t, s.l);
    if (why) return refusal(s.l, why);
    s = { ...s, v: Date.now() };
    renewed = await sessionCookie(s);
  }
  const res = route === "/__review/mark" && req.method === "POST" ? await markPage(s)
    : req.method === "GET" || req.method === "HEAD" ? await serveStaff(s)
    : new Response("method not allowed", { status: 405 });
  if (renewed) res.headers.append("set-cookie", renewed);
  return res;
}
