// The parts of review state that run anywhere: in the Bun build and in the Cloudflare Worker
// that takes marks. Only Web-standard APIs here, so the fingerprint a page is built with and the
// one the Worker checks at mark time are computed by the same code.
import { stripFrontMatter } from "./frontmatter.ts";

export type Change = { op: "-" | "+" | "~"; text: string; words?: Word[] };
export type Word = { op: "=" | "-" | "+"; text: string };
// A translation also carries where it stands against the page it was translated from: stale when
// that page's fingerprint no longer matches the source_hash the translation recorded.
export type SourceState = { rel: string; stale: boolean; changes?: Change[] };
export type ReviewState = { state: "reviewed" | "changed" | "new"; at?: string; by?: string; generatedBy?: string; changes?: Change[]; source?: SourceState };

// Staff review lives under this path of the docs host. A leading underscore keeps it clear of
// ordinary pages, since folders starting with "_" are never part of the site.
export const DEFAULT_MOUNT = "/_review";
// "" when review has the whole host to itself ("/"); otherwise "/name" with no trailing slash.
export function normalizeMount(m?: string | null) {
  const t = String(m ?? DEFAULT_MOUNT).trim().replace(/\/+$/, "");
  return t && !t.startsWith("/") ? "/" + t : t;
}
// review.mount from manifest.json, under readme_site or at the top level like redirects.
export function manifestMount(manifest: any) {
  const v = manifest?.readme_site?.review?.mount ?? manifest?.review?.mount;
  return normalizeMount(typeof v === "string" ? v : undefined);
}

// Trailing spaces, line endings and runs of blank lines are not edits a reviewer needs to see.
export const normalize = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

export async function fingerprintAsync(raw: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalize(stripFrontMatter(raw))));
  return "sha256:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function formatReviewDate(date?: string, months = MONTHS): string {
  if (!date) return "";
  const m = date.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const month = Number(m[2]), day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${day} ${months[month - 1]} ${m[1]}`;
  }
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return date.trim();
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// The status line in the page's own language. {by}, {date} and {source} (the source language's
// name) are filled in. English and Dutch are built in; manifest i18n.strings overrides per locale.
export type ReviewStrings = {
  generated: string; notReviewed: string; notReviewedByHuman: string;
  changed: string; changedOn: string; reviewed: string; reviewedOn: string;
  aPerson: string; sourceChanged: string; months: string[]; source?: string;
};
export const EN_STRINGS: ReviewStrings = {
  generated: "Automatically generated",
  notReviewed: "Not reviewed yet",
  notReviewedByHuman: "Not reviewed by a human yet",
  changed: "Changed since {by}'s review",
  changedOn: "Changed since {by}'s review on {date}",
  reviewed: "Reviewed by {by}",
  reviewedOn: "Reviewed by {by} on {date}",
  aPerson: "a person",
  sourceChanged: "The {source} page has changed since this translation",
  months: MONTHS,
};
const NL_STRINGS: ReviewStrings = {
  generated: "Automatisch gegenereerd",
  notReviewed: "Nog niet nagekeken",
  notReviewedByHuman: "Nog niet door een mens nagekeken",
  changed: "Gewijzigd sinds de controle door {by}",
  changedOn: "Gewijzigd sinds de controle door {by} op {date}",
  reviewed: "Nagekeken door {by}",
  reviewedOn: "Nagekeken door {by} op {date}",
  aPerson: "iemand",
  sourceChanged: "De oorspronkelijke pagina is gewijzigd sinds deze vertaling",
  months: ["jan", "feb", "mrt", "apr", "mei", "jun", "jul", "aug", "sep", "okt", "nov", "dec"],
};
const BUILT_IN: Record<string, ReviewStrings> = { en: EN_STRINGS, nl: NL_STRINGS };
const lang = (code?: string) => String(code || "").split("-")[0].toLowerCase();

// The language's name in English ("Dutch" for nl-NL), for staff-facing text and English lines.
export function languageName(code: string, fallback?: string) {
  try { const n = new Intl.DisplayNames(["en"], { type: "language" }).of(lang(code)); if (n && n !== lang(code)) return n; } catch {}
  return fallback || code;
}

export function reviewStrings(locale?: string, overrides?: Record<string, Partial<ReviewStrings>> | null, sourceLocale?: string): ReviewStrings {
  const base = { ...(BUILT_IN[lang(locale)] ?? EN_STRINGS) };
  if (lang(locale) === "nl" && lang(sourceLocale) === "en") base.sourceChanged = "De Engelse pagina is gewijzigd sinds deze vertaling";
  const own = overrides && locale ? (overrides[locale] ?? Object.entries(overrides).find(([k]) => k.toLowerCase() === locale.toLowerCase())?.[1]) : null;
  const merged = { ...base, ...(own && typeof own === "object" ? own : {}) } as ReviewStrings;
  if (!Array.isArray(merged.months) || merged.months.length !== 12) merged.months = base.months;
  merged.source ??= sourceLocale ? languageName(sourceLocale) : "original";
  return merged;
}

// Quiet status line shown under the page title, in the markdown twin, and in llms.txt.
// generated_by is kept in the front matter as a record; readers only learn that the page was
// generated, so the line reads the same whatever tool or person produced it.
// A translation whose source page moved on says so before anything else: its review, if any, was
// of a page that no longer matches the original.
export function reviewNote(r: ReviewState, S: ReviewStrings = EN_STRINGS) {
  const prefix = r.generatedBy ? `${S.generated} · ` : "";
  const by = r.by || S.aPerson;
  const date = formatReviewDate(r.at, S.months);
  const fill = (t: string) => t.replace(/\{by\}/g, by).replace(/\{date\}/g, date).replace(/\{source\}/g, S.source || "original");
  if (r.source?.stale) return prefix + fill(S.sourceChanged);
  if (r.state === "new") return r.generatedBy ? prefix + S.notReviewedByHuman : S.notReviewed;
  if (r.state === "changed") return prefix + fill(date ? S.changedOn : S.changed);
  return prefix + fill(date ? S.reviewedOn : S.reviewed);
}

export const needsReview = (r?: ReviewState) => !!r && (r.state !== "reviewed" || !!r.source?.stale);
