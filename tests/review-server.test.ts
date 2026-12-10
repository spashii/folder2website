import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseFrontMatter, stripFrontMatter } from "../frontmatter.ts";
import { configFromEnv, startReviewServer, PR_TITLE, REVIEW_BRANCH } from "../review-server.ts";
import { startFakeGitHub } from "./fake-github.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-review-server-"));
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
];
const fake = startFakeGitHub({ owner: "acme", repo: "handbook", files, users, clientId: "client-1", clientSecret: "client-secret-1" });
const env = (extra: Record<string, string> = {}) => ({
  GITHUB_CLIENT_ID: "client-1", GITHUB_CLIENT_SECRET: "client-secret-1", SESSION_SECRET: "s".repeat(40),
  F2W_REVIEW_REPO: "acme/handbook", F2W_REVIEW_PATH: "docs", F2W_GITHUB_API: fake.url, F2W_GITHUB_WEB: fake.url, ...extra,
});
const logs: string[] = [];
const start = async (name: string, extra: Record<string, string> = {}) => {
  const cfg = configFromEnv(env(extra), { dir: join(work, name), port: 0 });
  return startReviewServer({ ...cfg, refreshMs: 0, log: (m) => logs.push(m) });
};
let srv: Awaited<ReturnType<typeof startReviewServer>>;
let orgSrv: Awaited<ReturnType<typeof startReviewServer>>;
beforeAll(async () => {
  srv = await start("plain");
  orgSrv = await start("org", { F2W_REVIEW_ORG: "acme-docs" });
});
afterAll(() => { srv?.stop(); orgSrv?.stop(); fake.stop(); rmSync(work, { recursive: true, force: true }); });

const setCookie = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(name + "="))?.slice(name.length + 1);
async function signIn(base: string, code: string, next = "/") {
  const begin = await fetch(`${base}/auth/login?next=${encodeURIComponent(next)}`, { redirect: "manual" });
  const state = new URL(begin.headers.get("location")!).searchParams.get("state")!;
  const res = await fetch(`${base}/auth/callback?code=${code}&state=${state}`, { redirect: "manual", headers: { cookie: `f2w_oauth=${setCookie(begin, "f2w_oauth")}` } });
  return { res, cookie: setCookie(res, "f2w_session") ? `f2w_session=${setCookie(res, "f2w_session")}` : "" };
}
const page = async (cookie: string, path: string) => {
  const res = await fetch(srv.url + path, { headers: { cookie }, redirect: "manual" });
  return { res, html: await res.text() };
};
const formOf = (html: string) => {
  const form = html.match(/<form class="review-mark"[\s\S]*?<\/form>/)?.[0];
  if (!form) return null;
  const val = (n: string) => form.match(new RegExp(`name="${n}" value="([^"]*)"`))![1];
  return { csrf: val("csrf"), file: val("file"), hash: val("hash"), back: val("back") };
};
const post = (cookie: string, fields: Record<string, string>, json = true) => fetch(`${srv.url}/__review/mark`, {
  method: "POST", redirect: "manual", body: new URLSearchParams(fields),
  headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...(json ? { accept: "application/json" } : {}) },
});
const marksBy = (login: string) => fake.log(REVIEW_BRANCH).filter((c) => c.author === login && c.message.startsWith("docs(review)"));

test("every request needs a GitHub sign-in, started with a state the callback must return", async () => {
  for (const path of ["/", "/guide.html", "/search-index.json"]) {
    const res = await fetch(srv.url + path, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/auth/login?next=${encodeURIComponent(path)}`);
  }
  expect((await fetch(`${srv.url}/__review/mark`, { method: "POST", redirect: "manual", body: "file=guide.md" })).status).toBe(401);
  const begin = await fetch(`${srv.url}/auth/login`, { redirect: "manual" });
  const to = new URL(begin.headers.get("location")!);
  expect(to.origin + to.pathname).toBe(`${fake.url}/login/oauth/authorize`);
  expect(to.searchParams.get("client_id")).toBe("client-1");
  expect(to.searchParams.get("redirect_uri")).toBe(`${srv.url}/auth/callback`);
  expect(to.searchParams.get("state")!.length).toBeGreaterThan(20);
  // A public repo asks only for public_repo, so the token never reaches the reviewer's private repos.
  expect(to.searchParams.get("scope")).toBe("public_repo");
  const orgTo = new URL((await fetch(`${orgSrv.url}/auth/login`, { redirect: "manual" })).headers.get("location")!);
  expect(orgTo.searchParams.get("scope")).toBe("public_repo read:org");
  const priv = await start("private", { F2W_REVIEW_PRIVATE: "1" });
  const privTo = new URL((await fetch(`${priv.url}/auth/login`, { redirect: "manual" })).headers.get("location")!);
  expect(privTo.searchParams.get("scope")).toBe("repo");
  priv.stop();
  const cookie = begin.headers.getSetCookie()[0];
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).toContain("SameSite=Lax");
  // A callback whose state was not started in this browser is refused.
  const forged = await fetch(`${srv.url}/auth/callback?code=code-alex&state=made-up`, { redirect: "manual", headers: { cookie: `f2w_oauth=${setCookie(begin, "f2w_oauth")}` } });
  expect(forged.status).toBe(400);
  expect(setCookie(forged, "f2w_session")).toBeFalsy();
  // A tampered session cookie counts as no session.
  const { cookie: good } = await signIn(srv.url, "code-alex");
  expect((await fetch(srv.url + "/", { headers: { cookie: good.slice(0, -4) + "AAAA" }, redirect: "manual" })).status).toBe(302);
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
  const member = await signIn(orgSrv.url, "code-alex", "/guide.html");
  expect(member.res.status).toBe(302);
  expect(member.res.headers.get("location")).toBe("/guide.html");
});

test("a mark without the page's CSRF token is refused", async () => {
  const { cookie } = await signIn(srv.url, "code-alex");
  const form = formOf((await page(cookie, "/guide.html")).html)!;
  expect(form).not.toBeNull();
  const before = marksBy("alex-doe").length;
  const { csrf, ...rest } = form;
  expect((await post(cookie, rest)).status).toBe(403);
  expect((await post(cookie, { ...rest, csrf: "x".repeat(csrf.length) })).status).toBe(403);
  expect(marksBy("alex-doe").length).toBe(before);
  expect(fake.pulls.length).toBe(0);
});

test("a stale hash is refused when the page changed after it was rendered", async () => {
  const { cookie } = await signIn(srv.url, "code-alex");
  const form = formOf((await page(cookie, "/guide.html")).html)!;
  // The docs generator rewrites the page on main while the reviewer is reading.
  fake.pushToBase("docs/guide.md", files["docs/guide.md"].replace("Read this first.", "Read this first, then the access page."));
  const res = await post(cookie, form);
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("changed since you opened it");
  expect(marksBy("alex-doe").length).toBe(0);
  expect(parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/guide.md")!).data.reviewed_by).toBeUndefined();
  // Reloading shows the new text with a fresh fingerprint, which can be marked.
  const fresh = formOf((await page(cookie, "/guide.html")).html)!;
  expect(fresh.hash).not.toBe(form.hash);
  expect((await post(cookie, fresh)).status).toBe(200);
});

test("a good mark writes the three keys with the reviewer's token on the review branch and keeps one pull request", async () => {
  const { cookie } = await signIn(srv.url, "code-alex");
  const today = new Date().toISOString().slice(0, 10);
  const { html } = await page(cookie, "/access.html");
  const form = formOf(html)!;
  expect(html).toContain("Not reviewed by a human yet");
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
  // Nothing lands on the base branch directly.
  expect(fake.file("main", "docs/access.md")).toBe(mainBefore);
  expect(fake.log("main").some((c) => c.author === "alex-doe" && c.message.startsWith("docs(review)"))).toBe(false);
  expect(fake.calls.some((c) => c.method === "PUT" && c.body?.branch !== REVIEW_BRANCH)).toBe(false);
  expect(fake.pulls).toHaveLength(1);
  expect(fake.pulls[0]).toMatchObject({ title: PR_TITLE, head: REVIEW_BRANCH, base: "main", state: "open" });

  // Without JavaScript the form posts, the server rebuilds, and the page comes back reviewed.
  const homeForm = formOf((await page(cookie, "/")).html)!;
  const plainPost = await post(cookie, homeForm, false);
  expect(plainPost.status).toBe(303);
  expect(plainPost.headers.get("location")).toBe("/");
  expect(fake.pulls).toHaveLength(1);
  expect(fake.pulls[0].body).toContain("`access.md` reviewed by Alex Doe");
  expect(fake.pulls[0].body).toContain("`README.md` reviewed by Alex Doe");
  const reviewed = await page(cookie, "/access.html");
  expect(reviewed.html).toContain("Automatically generated · Reviewed by Alex Doe on");
  expect(formOf(reviewed.html)).toBeNull();

  // An admin with no display name is recorded by login.
  const casey = await signIn(srv.url, "code-casey");
  fake.pushToBase("docs/access.md", (fake.file("main", "docs/access.md") || files["docs/access.md"]).replace("monthly", "weekly"));
  const changed = await page(casey.cookie, "/access.html");
  expect(changed.html).toContain("Changed since Alex Doe's review");
  expect(changed.html).toContain('class="review-diff"');
  expect((await post(casey.cookie, formOf(changed.html)!)).status).toBe(200);
  expect(parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/access.md")!).data.reviewed_by).toBe("casey-poe");
  expect(fake.pulls).toHaveLength(1);
});
