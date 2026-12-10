// Optional YAML front matter parsing and serialization for markdown pages.
// Keeps front matter handling out of index.ts and review.ts.

export type FrontMatter = Record<string, string>;

export type ParsedFrontMatter = {
  data: FrontMatter;
  body: string;
  hasFrontMatter: boolean;
};

const FM_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const EMPTY_FM_RE = /^\uFEFF?---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/;
const KV_RE = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/;

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function formatYamlValue(val: string): string {
  if (!val) return '""';
  const needsQuote =
    /^\s|\s$/.test(val) ||
    /[\r\n"'#]/.test(val) ||
    /:(?:\s|$)/.test(val) ||
    /^[-?:,[\]{}&*!|>%@`]/.test(val) ||
    /^(?:true|false|null|~)$/i.test(val);
  return needsQuote ? JSON.stringify(val) : val;
}

export function parseFrontMatter(raw: string): ParsedFrontMatter {
  const m = raw.match(FM_RE);
  if (m) {
    const data: FrontMatter = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(KV_RE);
      if (kv) data[kv[1]] = unquoteYaml(kv[2]);
    }
    return { data, body: raw.slice(m[0].length), hasFrontMatter: true };
  }
  const empty = raw.match(EMPTY_FM_RE);
  if (empty) {
    return { data: {}, body: raw.slice(empty[0].length), hasFrontMatter: true };
  }
  return { data: {}, body: raw, hasFrontMatter: false };
}

export function stripFrontMatter(raw: string): string {
  return parseFrontMatter(raw).body;
}

export function hasReviewFrontMatter(data: FrontMatter): boolean {
  return Boolean(data.generated_by || data.reviewed_by || data.reviewed_at || data.review_hash || data.source_hash);
}

export function updateFrontMatter(raw: string, updates: Record<string, string>): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const m = raw.match(FM_RE);
  if (m) {
    const seen = new Set<string>();
    const lines = m[1].split(/\r?\n/).map((line) => {
      const kv = line.match(KV_RE);
      if (kv && Object.prototype.hasOwnProperty.call(updates, kv[1])) {
        seen.add(kv[1]);
        return `${kv[1]}: ${formatYamlValue(updates[kv[1]])}`;
      }
      return line;
    });
    for (const [k, v] of Object.entries(updates)) {
      if (!seen.has(k)) lines.push(`${k}: ${formatYamlValue(v)}`);
    }
    const body = raw.slice(m[0].length);
    return `---${eol}${lines.join(eol)}${eol}---${eol}${body}`;
  }
  const empty = raw.match(EMPTY_FM_RE);
  if (empty) {
    const lines = Object.entries(updates).map(([k, v]) => `${k}: ${formatYamlValue(v)}`);
    const body = raw.slice(empty[0].length);
    return `---${eol}${lines.join(eol)}${eol}---${eol}${body}`;
  }
  const lines = Object.entries(updates).map(([k, v]) => `${k}: ${formatYamlValue(v)}`);
  const sep = !raw || raw.startsWith("\n") || raw.startsWith("\r\n") ? "" : eol;
  return `---${eol}${lines.join(eol)}${eol}---${eol}${sep}${raw}`;
}
