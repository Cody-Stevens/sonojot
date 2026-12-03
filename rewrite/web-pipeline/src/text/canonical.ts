// Rust punctuation/canonical.rs: canonical passthrough. Text already in
// written form (ISO and written dates, times, versions, money, percentages,
// codes and identifiers, runs of written digits) is never re-rendered.
// Plain numbers ("25", "1,500", "4.2") are not canonical: they still combine
// with a spoken unit ("25 percent" -> "25%").
import type { Range } from "./shared.ts";

/** A whitespace token and its core: no surrounding quotes, brackets or sentence marks. */
export interface CanonicalToken {
  start: number;
  end: number;
  raw: string;
  /** Offset of the core inside `raw`. */
  coreStart: number;
  core: string;
}

const PROTECTED_ABBREVIATIONS = new Set(
  "mr. mrs. ms. dr. st. jr. sr. prof. inc. ltd. corp. co. vs. etc. u.s. u.k. u.n. e.u. a.m. p.m. ph.d. m.d. b.a. m.a. u.s.a.".split(" "),
);
const DOTTED_INITIALS = /^(?:[A-Za-z]\.){2,}$/;
const LEAD = new Set(["\"", "'", "(", "[", "{", "`", "“", "‘"]);
const TRAIL = new Set(["\"", "'", ")", "]", "}", "`", "”", "’", "?", "!", ",", ";", ":"]);
const ALPHA = /\p{Alphabetic}/u;

// Rust canonical.rs::split: [start, end) of the core, in UTF-16 units.
export function split(raw: string): [number, number] {
  let start = 0;
  while (start < raw.length) {
    const ch = raw[start]!;
    if (!LEAD.has(ch)) break;
    // A leading apostrophe stays for contractions like 'cause.
    if ((ch === "'" || ch === "’" || ch === "‘") && ALPHA.test(raw[start + 1] ?? "")) break;
    start += 1;
  }
  let end = raw.length;
  while (end > start) {
    const ch = raw[end - 1]!;
    const core = raw.slice(start, end);
    if (TRAIL.has(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ".") {
      if (!core.endsWith("..") && (PROTECTED_ABBREVIATIONS.has(core.toLowerCase()) || DOTTED_INITIALS.test(core))) break;
      end -= 1;
      continue;
    }
    if (ch === "-" && raw[end - 2] === "-") {
      end -= 1;
      continue;
    }
    break;
  }
  return [start, end];
}

export function tokens(text: string): CanonicalToken[] {
  const out: CanonicalToken[] = [];
  for (const m of text.matchAll(/[^\p{White_Space}]+/gu)) {
    const raw = m[0];
    const [left, right] = split(raw);
    if (left < right) out.push({ start: m.index, end: m.index + raw.length, raw, coreStart: left, core: raw.slice(left, right) });
  }
  return out;
}

const MONTHS = new Set(
  "January February March April May June July August September October November December Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec Jan. Feb. Mar. Apr. Jun. Jul. Aug. Sep. Sept. Oct. Nov. Dec.".split(" "),
);
// Capitalised only: "may 12 people" is not a date.
const month = (w: string) => MONTHS.has(w);
const day = (c: string) => /^(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$/.test(c);
const year = (c: string) => /^(?:1[0-9]|20)\d\d$/.test(c);
const plainNumber = (c: string) => /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$/.test(c);
const leadingZero = (c: string) => c.length > 1 && c.startsWith("0") && /^\d+$/.test(c);
const digits = (c: string) => c.length > 0 && /^\d+$/.test(c);

const DATE = /^\d{4}-\d{1,2}-\d{1,2}$|^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$|^\d{4}\/\d{1,2}\/\d{1,2}$/;
const TIME = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:[aApP][mM])?$/;
const VERSION = /^[vV]\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.]+)?$|^\d+(?:\.\d+){2,3}(?:[-+][0-9A-Za-z.]+)?$/;
const MONEY = /^[-+]?[$€£¥][\d,]*\d(?:\.\d+)?(?:[kKmMbB]n?)?$|^\d[\d,]*(?:\.\d+)?[€£]$/;
const PERCENT = /^[-+]?\d[\d,]*(?:\.\d+)?%$/;

// Rust canonical.rs::canonical_token.
export function canonicalToken(core: string): boolean {
  if (!core) return false;
  if (DATE.test(core) || TIME.test(core) || VERSION.test(core) || MONEY.test(core) || PERCENT.test(core)) return true;
  if (core.includes("://") || core.startsWith("www.") || (core.includes("@") && core.includes("."))) return true;
  if (leadingZero(core)) return true;
  const digit = /[0-9]/.test(core);
  const other = [...core].some((c) => ALPHA.test(c) || "-_/:#@.+".includes(c));
  // Written ordinals ("21st") fall under this rule as well.
  return digit && other && !plainNumber(core);
}

/** Per token: locked, and whether a later token of the same canonical group follows it. */
export interface Locks {
  locked: boolean[];
  inner: boolean[];
}

const MERIDIEM = new Set(["AM", "PM", "am", "pm", "a.m.", "p.m.", "A.M.", "P.M."]);

// Rust canonical.rs::locks.
export function locks(cores: readonly string[]): Locks {
  const n = cores.length;
  const out: Locks = { locked: Array<boolean>(n).fill(false), inner: Array<boolean>(n).fill(false) };
  const group = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      out.locked[k] = true;
      out.inner[k] = k + 1 < to;
    }
  };
  let i = 0;
  while (i < n) {
    const core = cores[i]!;
    if (month(core) && i + 1 < n) {
      const next = cores[i + 1]!;
      if (day(next)) {
        const to = i + 2 < n && year(cores[i + 2]!) ? i + 3 : i + 2;
        group(i, to);
        i = to;
        continue;
      }
      if (year(next)) {
        group(i, i + 2);
        i += 2;
        continue;
      }
    }
    if (day(core) && i + 1 < n && month(cores[i + 1]!)) {
      const to = i + 2 < n && year(cores[i + 2]!) ? i + 3 : i + 2;
      group(i, to);
      i = to;
      continue;
    }
    if (canonicalToken(core) && i + 1 < n && MERIDIEM.has(cores[i + 1]!) && core.includes(":")) {
      group(i, i + 2);
      i += 2;
      continue;
    }
    // Adjacent written digit groups; a number spaced in thousands is not a run.
    if (digits(core) && i + 1 < n && digits(cores[i + 1]!)) {
      let to = i + 1;
      while (to < n && digits(cores[to]!)) to += 1;
      const thousands =
        core.length >= 1 && core.length <= 3 && !core.startsWith("0") && cores.slice(i + 1, to).every((g) => g.length === 3);
      if (!thousands) group(i, to);
      i = to;
      continue;
    }
    if (canonicalToken(core)) group(i, i + 1);
    i += 1;
  }
  return out;
}

// Rust canonical.rs::spans: ranges of already-canonical text.
export function canonicalSpans(text: string): Range[] {
  const list = tokens(text);
  const lock = locks(list.map((t) => t.core));
  const out: Range[] = [];
  list.forEach((token, index) => {
    if (!lock.locked[index]) return;
    const start = token.start + token.coreStart,
      end = start + token.core.length;
    const last = out[out.length - 1];
    if (last && index > 0 && lock.locked[index - 1] && lock.inner[index - 1]) last[1] = end;
    else out.push([start, end]);
  });
  return out;
}
