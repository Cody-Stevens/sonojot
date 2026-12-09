export type InlineSpan =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "em"; text: string }
  | { kind: "code"; text: string };

export type NotesBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; spans: InlineSpan[] }
  | { kind: "task"; checked: boolean; indent: number; spans: InlineSpan[] }
  | { kind: "bullet"; indent: number; spans: InlineSpan[] }
  | { kind: "ordered"; marker: string; indent: number; spans: InlineSpan[] }
  | { kind: "rule" }
  | { kind: "paragraph"; spans: InlineSpan[] }
  | { kind: "blank" };

const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*/g;

export function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let cursor = 0;
  INLINE_RE.lastIndex = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      spans.push({ kind: "text", text: text.slice(cursor, start) });
    }
    if (match[1] !== undefined) {
      spans.push({ kind: "code", text: match[1] });
    } else if (match[2] !== undefined || match[3] !== undefined) {
      spans.push({ kind: "strong", text: match[2] ?? match[3] });
    } else if (match[4] !== undefined) {
      spans.push({ kind: "em", text: match[4] });
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) {
    spans.push({ kind: "text", text: text.slice(cursor) });
  }
  return spans.length ? spans : [{ kind: "text", text }];
}

function indentLevel(prefix: string): number {
  let spaces = 0;
  for (const ch of prefix) {
    spaces += ch === "\t" ? 2 : 1;
  }
  return Math.min(3, Math.floor(spaces / 2));
}

export function parseNotesMarkdown(source: string): NotesBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: NotesBlock[] = [];
  for (const line of lines) {
    if (!line.trim()) {
      blocks.push({ kind: "blank" });
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: "rule" });
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line.trimStart());
    if (heading) {
      const level = heading[1].length as 1 | 2 | 3 | 4;
      blocks.push({
        kind: "heading",
        level,
        spans: parseInline(heading[2].trim()),
      });
      continue;
    }
    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (task) {
      blocks.push({
        kind: "task",
        checked: task[2].toLowerCase() === "x",
        indent: indentLevel(task[1]),
        spans: parseInline(task[3]),
      });
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      blocks.push({
        kind: "bullet",
        indent: indentLevel(bullet[1]),
        spans: parseInline(bullet[2]),
      });
      continue;
    }
    const ordered = /^(\s*)(\d+\.)\s+(.+)$/.exec(line);
    if (ordered) {
      blocks.push({
        kind: "ordered",
        marker: ordered[2],
        indent: indentLevel(ordered[1]),
        spans: parseInline(ordered[3]),
      });
      continue;
    }
    blocks.push({ kind: "paragraph", spans: parseInline(line) });
  }
  return blocks;
}
