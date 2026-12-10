// A local stand-in for the parts of GitHub staff review talks to: the OAuth web flow
// and the REST endpoints for refs, trees, blobs, contents, merges, commits and pull requests.
// Tests and the local demo run against it so nothing ever reaches the real GitHub.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type FakeUser = {
  login: string;
  name?: string | null;
  token: string;
  code: string; // the OAuth code the fake authorize page hands back for this user
  permission: "admin" | "maintain" | "write" | "read" | "none";
  orgs?: string[];
};
type Commit = { sha: string; parents: string[]; files: Map<string, Content>; message: string; author: string; at: number };
type Pull = { number: number; title: string; body: string; head: string; base: string; state: "open" | "closed"; html_url: string };
export type Call = { method: string; path: string; login?: string; body?: any };

// Line-level three-way merge, as git does it, so a front matter edit on one side and a body edit
// on the other merge cleanly.
function mergeText(ours: string, base: string, theirs: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-merge-"));
  try {
    const [a, o, b] = ["ours", "base", "theirs"].map((n) => join(dir, n));
    writeFileSync(a, ours); writeFileSync(o, base); writeFileSync(b, theirs);
    const r = Bun.spawnSync(["git", "merge-file", "-p", a, o, b]);
    return r.exitCode === 0 ? r.stdout.toString() : null;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
type Content = string | Buffer;
const shaCache = new Map<Content, string>();
const bytes = (s: Content) => (typeof s === "string" ? Buffer.from(s, "utf8") : s);
const blobSha = (s: Content) => {
  let sha = shaCache.get(s);
  if (!sha) { const b = bytes(s); sha = createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex"); shaCache.set(s, sha); }
  return sha;
};
const b64 = (s: Content) => bytes(s).toString("base64");

export function startFakeGitHub(opts: {
  owner: string; repo: string; base?: string; port?: number;
  files: Record<string, Content>;
  users: FakeUser[];
  clientId: string; clientSecret: string;
  autoLogin?: string; // the user the fake authorize page signs in without asking
}) {
  const base = opts.base ?? "main";
  const full = `${opts.owner}/${opts.repo}`;
  const commits = new Map<string, Commit>();
  const branches = new Map<string, string>();
  const pulls: Pull[] = [];
  const calls: Call[] = [];
  let clock = 0;

  const blobs = new Map<string, Content>();
  const commit = (parents: string[], files: Map<string, Content>, message: string, author: string) => {
    for (const c of files.values()) blobs.set(blobSha(c), c);
    const sha = createHash("sha1").update(JSON.stringify([parents, [...files.keys()].map((k) => [k, blobSha(files.get(k)!)]), message, author, ++clock])).digest("hex");
    commits.set(sha, { sha, parents, files, message, author, at: clock });
    return sha;
  };
  branches.set(base, commit([], new Map(Object.entries(opts.files)), "initial docs", "docs-generator"));

  const ancestors = (sha: string) => {
    const seen = new Set<string>(), todo = [sha];
    while (todo.length) { const s = todo.pop()!; if (seen.has(s)) continue; seen.add(s); todo.push(...commits.get(s)!.parents); }
    return seen;
  };
  const mergeBase = (a: string, b: string) => {
    const inA = ancestors(a);
    return [...ancestors(b)].filter((s) => inA.has(s)).sort((x, y) => commits.get(y)!.at - commits.get(x)!.at)[0];
  };

  const userBy = (req: Request) => {
    const m = (req.headers.get("authorization") || "").match(/^(?:Bearer|token) (.+)$/);
    return m ? opts.users.find((u) => u.token === m[1]) : undefined;
  };
  const canPush = (u?: FakeUser) => !!u && ["admin", "maintain", "write"].includes(u.permission);
  const json = (data: any, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fail = (status: number, message: string) => json({ message }, status);

  const server = Bun.serve({
    port: opts.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method;
      let body: any;
      if (method !== "GET" && method !== "HEAD") {
        const text = await req.text();
        const type = req.headers.get("content-type") || "";
        body = type.includes("json") ? JSON.parse(text || "{}") : Object.fromEntries(new URLSearchParams(text));
      }
      const user = userBy(req);
      calls.push({ method, path: path + url.search, login: user?.login, body });

      // --- OAuth web flow
      if (path === "/login/oauth/authorize") {
        if (url.searchParams.get("client_id") !== opts.clientId) return new Response("unknown client", { status: 400 });
        const who = opts.users.find((u) => u.login === (url.searchParams.get("login") || opts.autoLogin));
        if (!who) return new Response("fake GitHub: no user to sign in", { status: 400 });
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("code", who.code);
        back.searchParams.set("state", url.searchParams.get("state") || "");
        return Response.redirect(back.toString(), 302);
      }
      if (path === "/login/oauth/access_token" && method === "POST") {
        if (body.client_id !== opts.clientId || body.client_secret !== opts.clientSecret) return json({ error: "incorrect_client_credentials" });
        const who = opts.users.find((u) => u.code === body.code);
        if (!who) return json({ error: "bad_verification_code" });
        return json({ access_token: who.token, token_type: "bearer", scope: "repo,read:org" });
      }

      // --- REST
      if (!user) return fail(401, "Requires authentication");
      if (path === "/user") return json({ login: user.login, name: user.name ?? null, id: 1 });
      let m;
      if ((m = path.match(/^\/user\/memberships\/orgs\/([^/]+)$/))) {
        return (user.orgs || []).includes(decodeURIComponent(m[1])) ? json({ state: "active", role: "member" }) : fail(404, "Not Found");
      }
      const prefix = `/repos/${full}/`;
      if (!path.startsWith(prefix)) return fail(404, "Not Found");
      if (user.permission === "none") return fail(404, "Not Found");
      const rest = path.slice(prefix.length);

      if ((m = rest.match(/^collaborators\/([^/]+)\/permission$/))) {
        if (!canPush(user)) return fail(403, "Must have push access to view collaborator permission.");
        const who = opts.users.find((u) => u.login === decodeURIComponent(m[1]));
        const permission = !who || who.permission === "none" ? "none" : who.permission === "maintain" ? "write" : who.permission;
        return json({ permission, role_name: who?.permission ?? "none", user: { login: who?.login } });
      }
      if ((m = rest.match(/^git\/ref\/heads\/(.+)$/)) && method === "GET") {
        const name = decodeURIComponent(m[1]);
        return branches.has(name) ? json({ ref: `refs/heads/${name}`, object: { sha: branches.get(name), type: "commit" } }) : fail(404, "Not Found");
      }
      if (rest === "git/refs" && method === "POST") {
        if (!canPush(user)) return fail(403, "Resource not accessible");
        const name = String(body.ref).replace(/^refs\/heads\//, "");
        if (branches.has(name)) return fail(422, "Reference already exists");
        if (!commits.has(body.sha)) return fail(422, "Object does not exist");
        branches.set(name, body.sha);
        return json({ ref: body.ref, object: { sha: body.sha } }, 201);
      }
      if (rest === "merges" && method === "POST") {
        if (!canPush(user)) return fail(403, "Resource not accessible");
        const into = branches.get(body.base), from = branches.get(body.head) ?? (commits.has(body.head) ? body.head : undefined);
        if (!into || !from) return fail(404, "Branch not found");
        if (ancestors(into).has(from)) return new Response(null, { status: 204 });
        const mb = commits.get(mergeBase(into, from))!.files, a = commits.get(into)!.files, b = commits.get(from)!.files;
        const files = new Map<string, Content>();
        for (const p of new Set([...mb.keys(), ...a.keys(), ...b.keys()])) {
          const o = mb.get(p), x = a.get(p), y = b.get(p);
          const same = (p?: Content, q?: Content) => p === q || (p !== undefined && q !== undefined && blobSha(p) === blobSha(q));
          let v: Content | undefined;
          if (same(x, y)) v = x; else if (same(x, o)) v = y; else if (same(y, o)) v = x;
          else if (x === undefined || y === undefined || o === undefined) return fail(409, "Merge conflict");
          else { const r = mergeText(String(x), String(o), String(y)); if (r === null) return fail(409, "Merge conflict"); v = r; }
          if (v !== undefined) files.set(p, v);
        }
        const sha = commit([into, from], files, body.commit_message || `Merge ${body.head} into ${body.base}`, user.login);
        branches.set(body.base, sha);
        return json({ sha }, 201);
      }
      if ((m = rest.match(/^git\/trees\/(.+)$/))) {
        const ref = decodeURIComponent(m[1]);
        const c = commits.get(branches.get(ref) ?? ref);
        if (!c) return fail(404, "Not Found");
        return json({ sha: c.sha, truncated: false, tree: [...c.files].map(([p, s]) => ({ path: p, type: "blob", mode: "100644", sha: blobSha(s), size: bytes(s).length })) });
      }
      if ((m = rest.match(/^git\/blobs\/([0-9a-f]{40})$/))) {
        const s = blobs.get(m[1]);
        return s === undefined ? fail(404, "Not Found") : json({ sha: m[1], encoding: "base64", content: b64(s), size: bytes(s).length });
      }
      if ((m = rest.match(/^contents\/(.+)$/))) {
        const file = m[1].split("/").map(decodeURIComponent).join("/");
        if (method === "GET") {
          const ref = url.searchParams.get("ref") || base;
          const c = commits.get(branches.get(ref) ?? ref);
          const s = c?.files.get(file);
          if (s === undefined) return fail(404, "Not Found");
          return json({ type: "file", path: file, sha: blobSha(s), encoding: "base64", content: b64(s).replace(/(.{60})/g, "$1\n") });
        }
        if (method === "PUT") {
          if (!canPush(user)) return fail(403, "Resource not accessible");
          const branch = body.branch || base;
          const head = branches.get(branch);
          if (!head) return fail(404, "Branch not found");
          const files = new Map(commits.get(head)!.files);
          const cur = files.get(file);
          if ((cur === undefined ? undefined : blobSha(cur)) !== body.sha) return fail(409, `${file} does not match ${body.sha}`);
          files.set(file, Buffer.from(body.content, "base64").toString("utf8"));
          const sha = commit([head], files, body.message, user.login);
          branches.set(branch, sha);
          return json({ content: { path: file, sha: blobSha(files.get(file)!) }, commit: { sha, message: body.message } });
        }
      }
      if (rest === "commits" && method === "GET") {
        const head = commits.get(branches.get(url.searchParams.get("sha") || base) ?? "");
        if (!head) return fail(404, "Not Found");
        const file = url.searchParams.get("path");
        const list = [...ancestors(head.sha)].map((s) => commits.get(s)!).sort((a, b) => b.at - a.at)
          .filter((c) => { if (!file) return true; const now = c.files.get(file), was = c.parents[0] ? commits.get(c.parents[0])!.files.get(file) : undefined; return (now && blobSha(now)) !== (was && blobSha(was)); })
          .slice(0, Number(url.searchParams.get("per_page") || 30));
        return json(list.map((c) => ({ sha: c.sha, commit: { message: c.message, author: { name: c.author } } })));
      }
      if (rest === "pulls" && method === "GET") {
        const head = url.searchParams.get("head"), want = url.searchParams.get("base"), state = url.searchParams.get("state") || "open";
        return json(pulls.filter((p) => (state === "all" || p.state === state) && (!head || `${opts.owner}:${p.head}` === head) && (!want || p.base === want)));
      }
      if (rest === "pulls" && method === "POST") {
        if (!canPush(user)) return fail(403, "Resource not accessible");
        if (pulls.some((p) => p.state === "open" && p.head === body.head && p.base === body.base)) return fail(422, "A pull request already exists");
        const pr: Pull = { number: pulls.length + 1, title: body.title, body: body.body || "", head: body.head, base: body.base, state: "open", html_url: `https://github.com/${full}/pull/${pulls.length + 1}` };
        pulls.push(pr);
        return json(pr, 201);
      }
      if ((m = rest.match(/^pulls\/(\d+)$/)) && method === "PATCH") {
        const pr = pulls.find((p) => p.number === Number(m[1]));
        if (!pr) return fail(404, "Not Found");
        if (body.title !== undefined) pr.title = body.title;
        if (body.body !== undefined) pr.body = body.body;
        return json(pr);
      }
      return fail(404, `fake GitHub has no ${method} ${path}`);
    },
  });

  return {
    url: server.url.origin,
    calls, pulls, branches,
    file: (branch: string, path: string) => { const c = commits.get(branches.get(branch)!)?.files.get(path); return c === undefined ? undefined : String(c); },
    files: (branch: string) => new Map([...commits.get(branches.get(branch)!)!.files].map(([k, v]) => [k, String(v)])),
    // Every version a file had on a branch, newest first, as a git log of it would list them.
    history: (branch: string, path: string) => [...ancestors(branches.get(branch)!)].map((s) => commits.get(s)!).sort((a, b) => b.at - a.at)
      .map((c) => c.files.get(path)).filter((c): c is Content => c !== undefined).map(String),
    log: (branch: string) => [...ancestors(branches.get(branch)!)].map((s) => commits.get(s)!).sort((a, b) => b.at - a.at),
    // Someone else changes the base branch, as a docs regeneration would.
    pushToBase: (path: string, content: Content, author = "docs-generator") => {
      const files = new Map(commits.get(branches.get(base)!)!.files);
      files.set(path, content);
      branches.set(base, commit([branches.get(base)!], files, `docs: update ${path}`, author));
    },
    stop: () => server.stop(true),
  };
}
