// Custom content lint rules loaded from manifest.json (readme_site.lint or top-level lint)
// and optional external JSON files passed via --lint-config <path>.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Severity, createDiagnostics } from "./check.ts";

export type ForbiddenRule = {
  id?: string;
  pattern: string;
  flags?: string;
  message: string;
  severity?: Severity;
  allow?: string[];
};

export type RequiredRule = {
  id?: string;
  pattern: string;
  flags?: string;
  message: string;
  severity?: Severity;
  files?: string[];
};

export type LintConfig = {
  forbidden?: ForbiddenRule[];
  required?: RequiredRule[];
};

export type LintPage = {
  mdRel: string;
  raw: string;
};

type Report = ReturnType<typeof createDiagnostics>["report"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asLintSection(v: unknown): LintConfig | null {
  if (!isRecord(v)) return null;
  const forbidden = Array.isArray(v.forbidden) ? (v.forbidden as ForbiddenRule[]) : undefined;
  const required = Array.isArray(v.required) ? (v.required as RequiredRule[]) : undefined;
  if (!forbidden && !required) return null;
  return { forbidden, required };
}

export function extractManifestLintConfig(manifest: unknown): LintConfig {
  if (!isRecord(manifest)) return {};
  const ext = isRecord(manifest.readme_site) ? manifest.readme_site : null;
  const fromExt = ext ? asLintSection(ext.lint) : null;
  if (fromExt) return fromExt;
  return asLintSection(manifest.lint) ?? {};
}

export function extractExternalLintConfig(parsed: unknown): LintConfig {
  if (!isRecord(parsed)) return {};
  if (isRecord(parsed.lint)) return asLintSection(parsed.lint) ?? {};
  if (isRecord(parsed.readme_site) && isRecord(parsed.readme_site.lint)) {
    return asLintSection(parsed.readme_site.lint) ?? {};
  }
  return asLintSection(parsed) ?? {};
}

export function mergeLintConfigs(...configs: Array<LintConfig | null | undefined>): Required<LintConfig> {
  const forbidden: ForbiddenRule[] = [];
  const required: RequiredRule[] = [];
  for (const cfg of configs) {
    if (!cfg) continue;
    if (Array.isArray(cfg.forbidden)) forbidden.push(...cfg.forbidden);
    if (Array.isArray(cfg.required)) required.push(...cfg.required);
  }
  return { forbidden, required };
}

export function resolveLintConfigPath(configPath: string, root: string): string {
  const fromCwd = resolve(configPath);
  if (existsSync(fromCwd)) return fromCwd;
  const fromRoot = resolve(root, configPath);
  if (existsSync(fromRoot)) return fromRoot;
  return fromCwd;
}

export async function loadLintConfigFile(configPath: string, root: string, report?: Report): Promise<LintConfig | null> {
  const abs = resolveLintConfigPath(configPath, root);
  if (!existsSync(abs)) {
    const msg = `lint config not found: ${configPath}`;
    if (report) report({ code: "lint/config", severity: "error", file: configPath, message: msg });
    else console.warn(`  ${msg}`);
    return null;
  }
  try {
    const parsed = JSON.parse(await Bun.file(abs).text());
    return extractExternalLintConfig(parsed);
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    const msg = `invalid lint config "${configPath}": ${err}`;
    if (report) report({ code: "lint/config", severity: "error", file: configPath, message: msg });
    else console.warn(`  ${msg}`);
    return null;
  }
}

export async function loadLintRules(
  manifest: unknown,
  configPaths: string[],
  root: string,
  report?: Report,
): Promise<Required<LintConfig>> {
  const configs: Array<LintConfig | null> = [extractManifestLintConfig(manifest)];
  for (const p of configPaths) {
    configs.push(await loadLintConfigFile(p, root, report));
  }
  return mergeLintConfigs(...configs);
}

export function stripFrontmatter(raw: string): { body: string; lineOffset: number } {
  const fmMatch = raw.match(/^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return { body: raw, lineOffset: 0 };
  const consumed = fmMatch[0];
  const lineOffset = (consumed.match(/\n/g) || []).length;
  return { body: raw.slice(consumed.length), lineOffset };
}

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out);
}

export function matchesPathPattern(file: string, pattern: string): boolean {
  const rel = file.replace(/\\/g, "/").replace(/^\.\//, "");
  const pat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!pat) return false;
  if (pat.endsWith("/")) return rel.startsWith(pat);
  if (!pat.includes("*") && !pat.includes("?")) {
    return rel === pat || rel.startsWith(pat + "/");
  }
  return globToRegExp(pat).test(rel);
}

function compileRuleRegex(pattern: string, flags: string, label: string): RegExp | null {
  try {
    return new RegExp(pattern, flags);
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    console.warn(`  lint rule ${label} ignored: invalid regex (${err})`);
    return null;
  }
}

export function runLintRules(pages: LintPage[], config: LintConfig, report: Report): void {
  const forbidden = config.forbidden ?? [];
  const required = config.required ?? [];
  if (!forbidden.length && !required.length) return;

  const compiledForbidden = forbidden
    .filter((r) => r && typeof r.pattern === "string" && r.pattern.length > 0)
    .map((rule) => {
      const baseFlags = rule.flags === undefined ? "gi" : rule.flags;
      const flags = baseFlags.includes("g") ? baseFlags : baseFlags + "g";
      const code = rule.id ? `lint/${rule.id}` : "lint/forbidden";
      const re = compileRuleRegex(rule.pattern, flags, code);
      return re ? { rule, re, code, severity: (rule.severity === "warn" ? "warn" : "error") as Severity } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const compiledRequired = required
    .filter((r) => r && typeof r.pattern === "string" && r.pattern.length > 0)
    .map((rule) => {
      const baseFlags = rule.flags === undefined ? "i" : rule.flags;
      const flags = baseFlags.replace(/g/g, "");
      const code = rule.id ? `lint/${rule.id}` : "lint/required";
      const re = compileRuleRegex(rule.pattern, flags, code);
      return re ? { rule, re, code, severity: (rule.severity === "error" ? "error" : "warn") as Severity } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  for (const page of pages) {
    const { body, lineOffset } = stripFrontmatter(page.raw);

    for (const { rule, re, code, severity } of compiledForbidden) {
      if (Array.isArray(rule.allow) && rule.allow.some((pat) => matchesPathPattern(page.mdRel, pat))) {
        continue;
      }
      re.lastIndex = 0;
      let pos = 0;
      let line = 1 + lineOffset;
      let lastNl = -1;
      for (const m of body.matchAll(re)) {
        const idx = m.index ?? 0;
        while (pos < idx) {
          if (body.charCodeAt(pos) === 10) {
            line++;
            lastNl = pos;
          }
          pos++;
        }
        report({
          code,
          severity,
          file: page.mdRel,
          line,
          column: idx - lastNl,
          message: rule.message || `forbidden pattern matched: ${rule.pattern}`,
        });
        if (m[0].length === 0) break;
      }
    }

    for (const { rule, re, code, severity } of compiledRequired) {
      if (Array.isArray(rule.files) && !rule.files.some((pat) => matchesPathPattern(page.mdRel, pat))) {
        continue;
      }
      if (!re.test(body)) {
        report({
          code,
          severity,
          file: page.mdRel,
          line: 1,
          column: 1,
          message: rule.message || `missing required pattern: ${rule.pattern}`,
        });
      }
    }
  }
}
