// Redirects declared in manifest.json (readme_site.redirects or top-level redirects).
// Emits static HTML redirect pages with relative URLs (safe under any subfolder) and
// a root `_redirects` file for hosts like Cloudflare Pages / Netlify.
import { join, posix } from "node:path";
import { locate, suggest, type createDiagnostics } from "./check.ts";

type Report = ReturnType<typeof createDiagnostics>["report"];

export type RedirectEntry = {
  rawFrom: string;
  rawTo: string;
  source: string;        // normalized source without leading/trailing slash ("" for root)
  targetHtml: string;    // resolved output .html path relative to site root
  hash: string;          // optional "#fragment"
  outFiles: string[];    // output .html file path(s) to write
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const safeJson = (s: string) => JSON.stringify(s).replace(/</g, "\\u003c");

export function readRedirectMap(manifest: Record<string, any> | null | undefined): Record<string, string> | null {
  if (!manifest || typeof manifest !== "object") return null;
  const raw = manifest.readme_site?.redirects ?? manifest.redirects;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, string>;
}

export function normalizeSource(rawFrom: string): string {
  const cleaned = String(rawFrom).trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";
  const norm = posix.normalize(cleaned).replace(/^\/+/, "").replace(/\/+$/, "");
  return norm === "." ? "" : norm;
}

export function normalizeTarget(rawTo: string, builtPages: Set<string>): { targetHtml: string; hash: string } {
  const str = String(rawTo).trim();
  const hashIdx = str.indexOf("#");
  const pathPart = (hashIdx >= 0 ? str.slice(0, hashIdx) : str).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  const hash = hashIdx >= 0 ? str.slice(hashIdx) : "";
  if (!pathPart || pathPart === ".") return { targetHtml: "index.html", hash };
  const norm = posix.normalize(pathPart).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!norm || norm === ".") return { targetHtml: "index.html", hash };
  if (/\.html$/i.test(norm)) return { targetHtml: norm, hash };
  if (/\.md$/i.test(norm)) {
    const html = norm.replace(/\.md$/i, ".html").replace(/(^|\/)readme\.html$/i, "$1index.html");
    return { targetHtml: html, hash };
  }
  const asFile = `${norm}.html`;
  if (builtPages.has(asFile)) return { targetHtml: asFile, hash };
  const asDirIndex = `${norm}/index.html`;
  if (builtPages.has(asDirIndex)) return { targetHtml: asDirIndex, hash };
  return { targetHtml: asFile, hash };
}

export function relativeRedirectUrl(fromHtml: string, targetHtml: string, hash = ""): string {
  const rel = posix.relative(posix.dirname(fromHtml), targetHtml) || posix.basename(targetHtml);
  return rel + hash;
}

export function redirectPageHtml(fromHtml: string, targetHtml: string, hash: string, baseUrl: string | null): string {
  const relUrl = relativeRedirectUrl(fromHtml, targetHtml, hash);
  const canonical = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/${targetHtml === "index.html" ? "" : targetHtml}`
    : relUrl;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="robots" content="noindex" />
    <title>Redirecting…</title>
    <link rel="canonical" href="${esc(canonical)}" />
    <meta http-equiv="refresh" content="0; url=${esc(relUrl)}" />
    <script>location.replace(${safeJson(relUrl)});</script>
  </head>
  <body>
    <p>Redirecting to <a href="${esc(relUrl)}">${esc(relUrl)}</a>…</p>
  </body>
</html>
`;
}

export function formatRedirectsFile(entries: RedirectEntry[]): string {
  return entries
    .map((e) => `/${e.source} /${e.targetHtml}${e.hash} 301`)
    .join("\n") + "\n";
}

export function resolveRedirects(
  manifest: Record<string, any> | null | undefined,
  builtPages: Set<string>,
  report: Report,
  opts: { manifestFile?: string; manifestRaw?: string } = {},
): RedirectEntry[] {
  const map = readRedirectMap(manifest);
  if (!map) return [];
  const file = opts.manifestFile || "manifest.json";
  const raw = opts.manifestRaw || "";
  const valid: RedirectEntry[] = [];

  for (const [rawFrom, rawTo] of Object.entries(map)) {
    if (typeof rawTo !== "string") continue;
    const source = normalizeSource(rawFrom);
    if (source.startsWith("..")) continue;

    const { targetHtml, hash } = normalizeTarget(rawTo, builtPages);
    let hasError = false;

    const keyPos = locate(raw, JSON.stringify(rawFrom));

    // Candidate output paths for this redirect source
    const candidates = source === ""
      ? ["index.html"]
      : /\.html$/i.test(source)
        ? [source]
        : [`${source}/index.html`, `${source}.html`];

    const shadowed = candidates.find((c) => builtPages.has(c));
    if (shadowed) {
      hasError = true;
      report({
        code: "redirect-shadows-page",
        severity: "error",
        file,
        ...keyPos,
        message: `redirect "${rawFrom}" shadows built page "${shadowed}"`,
        fix: { description: "remove this redirect, or change its source path" },
      });
    }

    if (!builtPages.has(targetHtml)) {
      hasError = true;
      const near = suggest(targetHtml, builtPages);
      report({
        code: "redirect-target-missing",
        severity: "error",
        file,
        ...keyPos,
        message: `redirect "${rawFrom}" -> "${rawTo}" points to "${targetHtml}", which does not exist`,
        fix: { description: near ? `did you mean "${near}"?` : "point the redirect at a built page, or remove it" },
      });
    }

    if (!hasError) {
      const outFiles = candidates.filter((c) => !builtPages.has(c));
      valid.push({ rawFrom, rawTo, source, targetHtml, hash, outFiles });
    }
  }

  return valid;
}

export async function emitRedirects(outDir: string, entries: RedirectEntry[], baseUrl: string | null): Promise<number> {
  if (!entries.length) return 0;
  let written = 0;
  for (const entry of entries) {
    for (const outFile of entry.outFiles) {
      const html = redirectPageHtml(outFile, entry.targetHtml, entry.hash, baseUrl);
      await Bun.write(join(outDir, outFile), html);
      written++;
    }
  }
  await Bun.write(join(outDir, "_redirects"), formatRedirectsFile(entries));
  return written;
}
