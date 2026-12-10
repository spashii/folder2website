// Serverless staff review: the portable handler (review-handler.ts) served by Bun over sites built
// by review-build.ts, against the fake GitHub. Each protection is planted as a defect once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseFrontMatter, stripFrontMatter } from "../frontmatter.ts";
import { fingerprint } from "../review.ts";
import { fingerprintAsync } from "../review-core.ts";
import { PR_TITLE, REVIEW_BRANCH } from "../review-handler.ts";
import { buildReviewSites } from "../review-build.ts";
import { startReviewPreview } from "../review-server.ts";
import { startFakeGitHub } from "./fake-github.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-review-"));
const files = {
  "README.md": "# Acme handbook repo\n",
  "docs/README.md": "---\ngenerated_by: docs generator\n---\n# Handbook\n\nStart here.\n\n- [Guide](guide.md)\n- [Access](access.md)\n",
  "docs/guide.md": "---\ngenerated_by: docs generator\naudience: staff\n---\n# Guide\n\nRead this first.\n",
  "docs/access.md": "---\ngenerated_by: docs generator\n---\n# Access\n\nKeys rotate monthly.\n",
};
const users = [
  { login: "alex-doe", name: "Alex Doe", token: "tok-alex", code: "code-alex", permission: "write" as const, orgs: ["acme-docs"] },
  { login: "jordan-roe", name: "Jordan Roe", token: "tok-jordan", code: "code-jordan", permission: "read" as const, orgs: ["acme-docs"] },
  { login: "casey-poe", name: null, token: "tok-casey", code: "code-casey", permission: "admin" as const, orgs: [] },
  { login: "ci-bot", name: "CI", token: "tok-ci", code: "code-ci", permission: "write" as const, orgs: [] },
];
const fake = startFakeGitHub({ owner: "acme", repo: "handbook", files, users, clientId: "client-1", clientSecret: "client-secret-1" });
const env = (extra: Record<string, string> = {}) => ({
  GITHUB_CLIENT_ID: "client-1", GITHUB_CLIENT_SECRET: "client-secret-1", SESSION_SECRET: "s".repeat(40),
  F2W_REVIEW_REPO: "acme/handbook", F2W_REVIEW_PATH: "docs", F2W_GITHUB_API: fake.url, F2W_GITHUB_WEB: fake.url, ...extra,
});
const logs: string[] = [];
const dist = join(work, "dist");

// What the deploy workflow does on every push: check out main as the reader site and
// docs-review/marks with main merged in as the staff site, then build both.
async function rebuild(out = dist, mount?: string) {
  const branch = fake.branches.has(REVIEW_BRANCH) ? REVIEW_BRANCH : "main";
  if (branch === REVIEW_BRANCH) await fetch(`${fake.url}/repos/acme/handbook/merges`, { method: "POST", headers: { authorization: "Bearer tok-ci", "content-type": "application/json" }, body: JSON.stringify({ base: REVIEW_BRANCH, head: "main" }) });
  const checkout = (b: string, name: string) => {
    const dir = join(work, "src", name);
    rmSync(dir, { recursive: true, force: true });
    for (const [p, c] of fake.files(b)) {
      if (!p.startsWith("docs/")) continue;
      mkdirSync(dirname(join(dir, p.slice(5))), { recursive: true });
      writeFileSync(join(dir, p.slice(5)), c);
    }
    return dir;
  };
  await buildReviewSites({ reader: checkout("main", "reader"), staff: checkout(branch, "staff"), out, mount, history: (rel) => fake.history(branch, "docs/" + rel), quiet: true });
}

let srv: ReturnType<typeof startReviewPreview>;
let orgSrv: ReturnType<typeof startReviewPreview>;
const start = (extra: Record<string, string> = {}, dir = dist) => startReviewPreview({ dir, port: 0, env: env(extra), log: (m) => logs.push(m) });
beforeAll(async () => {
  await rebuild();
  srv = start();
  orgSrv = start({ F2W_REVIEW_ORG: "acme-docs" });
});
afterAll(() => { srv?.stop(); orgSrv?.stop(); fake.stop(); rmSync(work, { recursive: true, force: true }); });

const setCookie = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(name + "="))?.slice(name.length + 1);
async function signIn(base: string, code: string, next = "/_review/", mount = "/_review") {
  const begin = await fetch(`${base}${mount}/auth/login?next=${encodeURIComponent(next)}`, { redirect: "manual" });
  const state = new URL(begin.headers.get("location")!).searchParams.get("state")!;
  const res = await fetch(`${base}${mount}/auth/callback?code=${code}&state=${state}`, { redirect: "manual", headers: { cookie: `f2w_oauth=${setCookie(begin, "f2w_oauth")}` } });
  return { res, cookie: setCookie(res, "f2w_session") ? `f2w_session=${setCookie(res, "f2w_session")}` : "" };
}
const page = async (cookie: string, path: string, base = srv.url) => {
  const res = await fetch(base + path, { headers: { cookie }, redirect: "follow" });
  return { res, html: await res.text() };
};
const formOf = (html: string) => {
  const form = html.match(/<form class="review-mark"[\s\S]*?<\/form>/)?.[0];
  if (!form) return null;
  const val = (n: string) => form.match(new RegExp(`name="${n}" value="([^"]*)"`))![1];
  return { csrf: val("csrf"), file: val("file"), hash: val("hash"), back: val("back") };
};
const post = (cookie: string, fields: Record<string, string>, json = true) => fetch(`${srv.url}/_review/__review/mark`, {
  method: "POST", redirect: "manual", body: new URLSearchParams(fields),
  headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...(json ? { accept: "application/json" } : {}) },
});
const marksBy = (login: string) => fake.branches.has(REVIEW_BRANCH) ? fake.log(REVIEW_BRANCH).filter((c) => c.author === login && c.message.startsWith("docs(review)")) : [];

test("the fingerprint the Worker checks equals the one the build writes", async () => {
  for (const raw of Object.values(files)) expect(await fingerprintAsync(raw)).toBe(fingerprint(raw));
  expect(await fingerprintAsync("---\na: b\n---\n# Tëst — ünïcode\r\n\r\n\r\nline  \n")).toBe(fingerprint("# Tëst — ünïcode\n\nline\n"));
});

test("the Worker bundle uses only Web-standard APIs", async () => {
  const r = await Bun.build({ entrypoints: [join(import.meta.dir, "..", "worker.ts")], target: "browser" });
  expect(r.success).toBe(true);
  const code = await r.outputs[0].text();
  expect(code).not.toMatch(/node:|require\(|Bun\./);
});

test("the reader site needs no sign-in and shows no staff markers", async () => {
  const res = await fetch(srv.url + "/guide.html", { redirect: "manual" });
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("Not reviewed by a human yet");
  expect(html).not.toContain('class="review-dot"');
  expect(html).not.toContain("f2w:mark");
  expect(html).not.toContain("Mark reviewed");
});

test("every staff request needs a GitHub sign-in, started with a state the callback must return", async () => {
  for (const path of ["/_review/", "/_review/guide.html", "/_review/search-index.json"]) {
    const res = await fetch(srv.url + path, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/_review/auth/login?next=${encodeURIComponent(path)}`);
  }
  expect((await fetch(`${srv.url}/_review`, { redirect: "manual" })).headers.get("location")).toBe("/_review/");
  expect((await fetch(`${srv.url}/_review/__review/mark`, { method: "POST", redirect: "manual", body: "file=guide.md" })).status).toBe(401);
  const begin = await fetch(`${srv.url}/_review/auth/login`, { redirect: "manual" });
  const to = new URL(begin.headers.get("location")!);
  expect(to.origin + to.pathname).toBe(`${fake.url}/login/oauth/authorize`);
  expect(to.searchParams.get("client_id")).toBe("client-1");
  expect(to.searchParams.get("redirect_uri")).toBe(`${srv.url}/_review/auth/callback`);
  expect(to.searchParams.get("state")!.length).toBeGreaterThan(20);
  // A public repo asks only for public_repo, so the token never reaches the reviewer's private repos.
  expect(to.searchParams.get("scope")).toBe("public_repo");
  const orgTo = new URL((await fetch(`${orgSrv.url}/_review/auth/login`, { redirect: "manual" })).headers.get("location")!);
  expect(orgTo.searchParams.get("scope")).toBe("public_repo read:org");
  const priv = start({ F2W_REVIEW_PRIVATE: "1", F2W_REVIEW_URL: "https://docs.acme.test" });
  const privTo = new URL((await fetch(`${priv.url}/_review/auth/login`, { redirect: "manual" })).headers.get("location")!);
  expect(privTo.searchParams.get("scope")).toBe("repo");
  expect(privTo.searchParams.get("redirect_uri")).toBe("https://docs.acme.test/_review/auth/callback");
  priv.stop();
  const cookie = begin.headers.getSetCookie()[0];
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).toContain("SameSite=Lax");
  expect(cookie).toContain("Path=/_review");
  // A callback whose state was not started in this browser is refused.
  const forged = await fetch(`${srv.url}/_review/auth/callback?code=code-alex&state=made-up`, { redirect: "manual", headers: { cookie: `f2w_oauth=${setCookie(begin, "f2w_oauth")}` } });
  expect(forged.status).toBe(400);
  expect(setCookie(forged, "f2w_session")).toBeFalsy();
  // A tampered session cookie counts as no session.
  const { cookie: good } = await signIn(srv.url, "code-alex");
  expect((await fetch(srv.url + "/_review/", { headers: { cookie: good } , redirect: "manual" })).status).toBe(200);
  expect((await fetch(srv.url + "/_review/", { headers: { cookie: good.slice(0, -4) + "AAAA" }, redirect: "manual" })).status).toBe(302);
  // A sign-in cannot be used to bounce to the reader site or elsewhere.
  expect((await signIn(srv.url, "code-alex", "//evil.test/")).res.headers.get("location")).toBe("/_review/");
  expect(logs.join("\n")).not.toContain("tok-alex");
});

test("a signed-in GitHub user without write access to the repo is refused", async () => {
  const { res, cookie } = await signIn(srv.url, "code-jordan");
  expect(res.status).toBe(403);
  expect(await res.text()).toContain("write access to acme/handbook");
  expect(cookie).toBe("");
});

test("with F2W_REVIEW_ORG set, a repo admin outside the org is refused and a member gets in", async () => {
  const outsider = await signIn(orgSrv.url, "code-casey");
  expect(outsider.res.status).toBe(403);
  expect(await outsider.res.text()).toContain("members of acme-docs");
  expect(outsider.cookie).toBe("");
  // Without the org rule the same person may review.
  expect((await signIn(srv.url, "code-casey")).res.status).toBe(302);
  const member = await signIn(orgSrv.url, "code-alex", "/_review/guide.html");
  expect(member.res.status).toBe(302);
  expect(member.res.headers.get("location")).toBe("/_review/guide.html");
});

test("a mark without the page's CSRF token is refused", async () => {
  const { cookie } = await signIn(srv.url, "code-alex");
  const form = formOf((await page(cookie, "/_review/guide.html")).html)!;
  expect(form).not.toBeNull();
  const before = marksBy("alex-doe").length;
  const { csrf, ...rest } = form;
  expect((await post(cookie, rest)).status).toBe(403);
  expect((await post(cookie, { ...rest, csrf: "x".repeat(csrf.length) })).status).toBe(403);
  expect((await post(cookie, { ...form, file: "../README.md" })).status).toBe(400);
  expect(marksBy("alex-doe").length).toBe(before);
  expect(fake.pulls.length).toBe(0);
});

test("a stale hash is refused when the page changed on GitHub after the build", async () => {
  const { cookie } = await signIn(srv.url, "code-alex");
  const form = formOf((await page(cookie, "/_review/guide.html")).html)!;
  // The docs generator rewrites the page on main; the site has not rebuilt yet.
  fake.pushToBase("docs/guide.md", files["docs/guide.md"].replace("Read this first.", "Read this first, then the access page."));
  const res = await post(cookie, form);
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("changed since you opened it");
  expect(marksBy("alex-doe").length).toBe(0);
  expect(parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/guide.md")!).data.reviewed_by).toBeUndefined();
  // After the rebuild the page shows the new text with a fresh fingerprint, which can be marked.
  await rebuild();
  const fresh = formOf((await page(cookie, "/_review/guide.html")).html)!;
  expect(fresh.hash).not.toBe(form.hash);
  expect((await post(cookie, fresh)).status).toBe(200);
});

test("a good mark writes the three keys with the reviewer's token on the review branch and keeps one pull request", async () => {
  const { cookie } = await signIn(srv.url, "code-alex");
  const today = new Date().toISOString().slice(0, 10);
  const { html } = await page(cookie, "/_review/access.html");
  const form = formOf(html)!;
  expect(html).toContain("Not reviewed by a human yet");
  expect(html).toContain("signed in as Alex Doe");
  const mainBefore = fake.file("main", "docs/access.md");

  const res = await post(cookie, form);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, status: expect.stringMatching(/^Automatically generated · Reviewed by Alex Doe on \d+ \w{3} \d{4}$/) });

  const after = fake.file(REVIEW_BRANCH, "docs/access.md")!;
  const fm = parseFrontMatter(after).data;
  expect(fm).toEqual({ generated_by: "docs generator", reviewed_by: "Alex Doe", reviewed_at: today, review_hash: form.hash });
  expect(stripFrontMatter(after)).toBe(stripFrontMatter(files["docs/access.md"]));
  const commit = fake.log(REVIEW_BRANCH)[0];
  expect(commit.author).toBe("alex-doe");
  expect(commit.message).toBe("docs(review): mark access.md reviewed");
  // A second tap before the site rebuilds answers the same and commits nothing.
  const again = await post(cookie, form);
  expect((await again.json()).status).toContain("Reviewed by Alex Doe");
  expect(marksBy("alex-doe").filter((c) => c.message.includes("access.md"))).toHaveLength(1);
  // Nothing lands on the base branch directly.
  expect(fake.file("main", "docs/access.md")).toBe(mainBefore);
  expect(fake.log("main").some((c) => c.author === "alex-doe" && c.message.startsWith("docs(review)"))).toBe(false);
  expect(fake.calls.some((c) => c.method === "PUT" && c.body?.branch !== REVIEW_BRANCH)).toBe(false);
  expect(fake.pulls).toHaveLength(1);
  expect(fake.pulls[0]).toMatchObject({ title: PR_TITLE, head: REVIEW_BRANCH, base: "main", state: "open" });

  // Without JavaScript the form posts and a short page confirms the mark.
  const homeForm = formOf((await page(cookie, "/_review/")).html)!;
  const plainPost = await post(cookie, homeForm, false);
  expect(plainPost.status).toBe(200);
  expect(await plainPost.text()).toContain('href="/_review/"');
  expect(fake.pulls).toHaveLength(1);
  expect(fake.pulls[0].body).toContain("`access.md` reviewed by Alex Doe");
  expect(fake.pulls[0].body).toContain("`README.md` reviewed by Alex Doe");

  // The push to docs-review/marks rebuilds the site; the next load shows the mark.
  await rebuild();
  const reviewed = await page(cookie, "/_review/access.html");
  expect(reviewed.html).toContain("Automatically generated · Reviewed by Alex Doe on");
  expect(formOf(reviewed.html)).toBeNull();

  // An admin with no display name is recorded by login; a changed page shows what changed,
  // from the reviewed text found in the file's history.
  const casey = await signIn(srv.url, "code-casey");
  fake.pushToBase("docs/access.md", (fake.file("main", "docs/access.md") || files["docs/access.md"]).replace("monthly", "weekly"));
  await rebuild();
  const changed = await page(casey.cookie, "/_review/access.html");
  expect(changed.html).toContain("Changed since Alex Doe's review");
  expect(changed.html).toContain('class="review-diff"');
  expect((await post(casey.cookie, formOf(changed.html)!)).status).toBe(200);
  expect(parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/access.md")!).data.reviewed_by).toBe("casey-poe");
  expect(fake.pulls).toHaveLength(1);
  expect(fake.file("main", "docs/access.md")).not.toContain("reviewed_by");
});

test("review can run on a hostname of its own, with no reader site", async () => {
  const own = join(work, "own");
  await rebuild(own, "");
  const host = start({ F2W_REVIEW_MOUNT: "/" }, own);
  const res = await fetch(host.url + "/", { redirect: "manual" });
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent("/")}`);
  const { cookie } = await signIn(host.url, "code-alex", "/", "");
  const html = await page(cookie, "/guide.html", host.url);
  expect(html.res.status).toBe(200);
  expect(html.html).toContain('href="/auth/logout"');
  const begin = await fetch(`${host.url}/auth/login`, { redirect: "manual" });
  expect(begin.headers.getSetCookie()[0]).toContain("Path=/;");
  host.stop();
});
