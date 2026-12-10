// The parts of review state that run anywhere: in the Bun build and in the Cloudflare Worker
// that takes marks. Only Web-standard APIs here, so the fingerprint a page is built with and the
// one the Worker checks at mark time are computed by the same code.
import { stripFrontMatter } from "./frontmatter.ts";

export type Change = { op: "-" | "+" | "~"; text: string; words?: Word[] };
export type Word = { op: "=" | "-" | "+"; text: string };
export type ReviewState = { state: "reviewed" | "changed" | "new"; at?: string; by?: string; generatedBy?: string; changes?: Change[] };

// Trailing spaces, line endings and runs of blank lines are not edits a reviewer needs to see.
export const normalize = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

export async function fingerprintAsync(raw: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalize(stripFrontMatter(raw))));
  return "sha256:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function formatReviewDate(date?: string): string {
  if (!date) return "";
  const m = date.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const month = Number(m[2]), day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${day} ${MONTHS[month - 1]} ${m[1]}`;
  }
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return date.trim();
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// Quiet status line shown under the page title, in the markdown twin, and in llms.txt.
// generated_by is kept in the front matter as a record; readers only learn that the page was
// generated, so the line reads the same whatever tool or person produced it.
export function reviewNote(r: ReviewState) {
  const prefix = r.generatedBy ? "Automatically generated · " : "";
  if (r.state === "new") return r.generatedBy ? `${prefix}Not reviewed by a human yet` : "Not reviewed yet";
  const by = r.by || "a person";
  const date = formatReviewDate(r.at);
  if (r.state === "changed") return `${prefix}Changed since ${by}'s review${date ? ` on ${date}` : ""}`;
  return `${prefix}Reviewed by ${by}${date ? ` on ${date}` : ""}`;
}
