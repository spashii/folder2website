// Staff review of a translation through the Worker handler: the mark records the source page's
// fingerprint, refuses a source that moved on since the page was opened, and an out-of-date
// translation shows what changed in the source since.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseFrontMatter } from "../frontmatter.ts";
import { fingerprint } from "../review.ts";
import { REVIEW_BRANCH } from "../review-handler.ts";
import { buildReviewSites } from "../review-build.ts";
import { startReviewPreview } from "../review-server.ts";
import { startFakeGitHub } from "./fake-github.ts";

const work = mkdtempSync(join(tmpdir(), "folder2website-review-i18n-"));
const guide = "---\ngenerated_by: docs generator\n---\n# Guide\n\nRead this first.\n";
const files = {
  "docs/manifest.json": JSON.stringify({ name: "Orchard", readme_site: { i18n: { defaultLocale: "en-GB", locales: [{ code: "en-GB", label: "English" }, { code: "nl-NL", label: "Nederlands" }] } } }),
  "docs/README.md": "# Orchard\n\n- [Guide](guide.md)\n",
  "docs/README.nl-NL.md": "# Boomgaard\n\n- [Gids](guide.nl-NL.md)\n",
  "docs/guide.md": guide,
  "docs/guide.nl-NL.md": `---\ngenerated_by: docs generator\nsource_hash: ${fingerprint(guide)}\n---\n# Gids\n\nLees dit eerst.\n`,
};
const users = [{ login: "alex-doe", name: "Alex Doe", token: "tok-alex", code: "code-alex", permission: "write" as const, orgs: [] }, { login: "ci-bot", name: "CI", token: "tok-ci", code: "code-ci", permission: "write" as const, orgs: [] }];
const fake = startFakeGitHub({ owner: "acme", repo: "orchard", files, users, clientId: "client-1", clientSecret: "client-secret-1" });
const dist = join(work, "dist");

async function rebuild() {
  const branch = fake.branches.has(REVIEW_BRANCH) ? REVIEW_BRANCH : "main";
  if (branch === REVIEW_BRANCH) await fetch(`${fake.url}/repos/acme/orchard/merges`, { method: "POST", headers: { authorization: "Bearer tok-ci", "content-type": "application/json" }, body: JSON.stringify({ base: REVIEW_BRANCH, head: "main" }) });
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
  await buildReviewSites({ reader: checkout("main", "reader"), staff: checkout(branch, "staff"), out: dist, history: (rel) => fake.history(branch, "docs/" + rel), quiet: true });
}

let srv: ReturnType<typeof startReviewPreview>;
beforeAll(async () => {
  await rebuild();
  srv = startReviewPreview({ dir: dist, port: 0, log: () => {}, env: {
    GITHUB_CLIENT_ID: "client-1", GITHUB_CLIENT_SECRET: "client-secret-1", SESSION_SECRET: "s".repeat(40),
    F2W_REVIEW_REPO: "acme/orchard", F2W_REVIEW_PATH: "docs", F2W_GITHUB_API: fake.url, F2W_GITHUB_WEB: fake.url,
  } });
});
afterAll(() => { srv?.stop(); fake.stop(); rmSync(work, { recursive: true, force: true }); });

const setCookie = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(name + "="))?.slice(name.length + 1);
async function signIn() {
  const begin = await fetch(`${srv.url}/_review/auth/login`, { redirect: "manual" });
  const state = new URL(begin.headers.get("location")!).searchParams.get("state")!;
  const res = await fetch(`${srv.url}/_review/auth/callback?code=code-alex&state=${state}`, { redirect: "manual", headers: { cookie: `f2w_oauth=${setCookie(begin, "f2w_oauth")}` } });
  return `f2w_session=${setCookie(res, "f2w_session")}`;
}
const page = async (cookie: string, path: string) => (await fetch(srv.url + path, { headers: { cookie } })).text();
const formOf = (html: string) => {
  const form = html.match(/<form class="review-mark"[\s\S]*?<\/form>/)?.[0];
  if (!form) return null;
  return Object.fromEntries([...form.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&quot;/g, '"').replace(/&amp;/g, "&")]));
};
const post = (cookie: string, fields: Record<string, string>) => fetch(`${srv.url}/_review/__review/mark`, {
  method: "POST", body: new URLSearchParams(fields),
  headers: { cookie, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
});

test("Mark reviewed on a translation checks and records the source page it was compared with", async () => {
  const cookie = await signIn();
  const form = formOf(await page(cookie, "/_review/guide.nl-NL.html"))!;
  expect(form).toMatchObject({ file: "guide.nl-NL.md", lang: "nl-NL", source: "guide.md", source_hash: fingerprint(guide) });

  // Only the page's own source can stand in as its source.
  expect((await post(cookie, { ...form, source: "README.md" })).status).toBe(400);

  // The English page changes on main after the build: the reviewer has not seen it.
  const newer = guide.replace("Read this first.", "Read this first, then the pruning page.");
  fake.pushToBase("docs/guide.md", newer);
  const refused = await post(cookie, form);
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toContain("The page this translates changed since you opened it");
  expect(parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/guide.nl-NL.md")!).data.reviewed_by).toBeUndefined();

  // After the rebuild the translation reads out of date, with what changed in English since.
  await rebuild();
  const stale = await page(cookie, "/_review/guide.nl-NL.html");
  expect(stale).toContain("De Engelse pagina is gewijzigd sinds deze vertaling");
  expect(stale).toContain("<summary>What changed in the English page since</summary>");
  expect(stale).toContain("Added: </span>Read this first, then the pruning page.</div>");
  expect(await page(cookie, "/_review/")).toContain("Dutch: 0 of 2 reviewed, 1 out of date");
  expect(await (await fetch(srv.url + "/guide.nl-NL.html")).text()).toContain("Automatisch gegenereerd · De Engelse pagina is gewijzigd sinds deze vertaling");

  const fresh = formOf(stale)!;
  expect(fresh.source_hash).toBe(fingerprint(newer));
  const ok = await post(cookie, fresh);
  expect(ok.status).toBe(200);
  expect((await ok.json()).status).toMatch(/^Automatisch gegenereerd · Nagekeken door Alex Doe op \d+ \w+ \d{4}$/);
  const fm = parseFrontMatter(fake.file(REVIEW_BRANCH, "docs/guide.nl-NL.md")!).data;
  expect(fm).toMatchObject({ reviewed_by: "Alex Doe", review_hash: fresh.hash, source_hash: fingerprint(newer) });

  await rebuild();
  expect(await page(cookie, "/_review/")).toContain("Dutch: 1 of 2 reviewed");
  expect(formOf(await page(cookie, "/_review/guide.nl-NL.html"))).toBeNull();
});
