// Local preview of serverless staff review: the same handler the Cloudflare Worker runs, served by
// Bun from a folder built by review-build.ts. Configured by the same environment variables.
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { type Assets, handle, mountOf } from "./review-handler.ts";

// The Workers static-assets binding, from a folder: exact file, folder index, or page.html.
export function folderAssets(dir: string): Assets {
  const root = resolve(dir);
  const inside = (p: string) => { const full = resolve(root, "." + p); return full === root || full.startsWith(root + sep) ? full : null; };
  const isFile = (p: string | null) => !!p && existsSync(p) && statSync(p).isFile();
  return {
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      for (const cand of [path, path.endsWith("/") ? path + "index.html" : path + "/index.html", path + ".html"]) {
        const file = inside(cand);
        if (isFile(file)) return new Response(Bun.file(file!));
      }
      return new Response("Not found", { status: 404 });
    },
  };
}

export function startReviewPreview({ dir, port, env = process.env, log }: { dir: string; port: number; env?: Record<string, any>; log?: (m: string) => void }) {
  const ASSETS = folderAssets(dir);
  const full = { ...env, ASSETS, ...(log ? { F2W_LOG: log } : {}) };
  const server = Bun.serve({ port, fetch: (req) => handle(req, full) });
  return { url: server.url.origin, stop: () => server.stop(true) };
}

export async function runFromCli({ dir, port }: { dir: string; port: number; argv: string[] }) {
  if (!existsSync(dir)) { console.error(`${dir} does not exist: build it first with bun review-build.ts`); process.exit(1); }
  const srv = startReviewPreview({ dir, port });
  const mount = mountOf(process.env);
  console.log(`staff review preview: ${srv.url}${mount || "/"}${mount ? `  (reader: ${srv.url}/)` : ""}`);
}
