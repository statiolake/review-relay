/**
 * What changed inside a changed line: the spans of a deleted line and of the
 * added one it became. No DOM.
 */
import type { ViewLine } from "../machine/protocol.js";

/** From (inclusive) and to (exclusive), in the line's text. */
export type Span = readonly [from: number, to: number];

/** Beyond this many words the middle is one change: the comparison is by every pair. */
const COMPARED = 400;
/** Lines that share less than this are two lines, not one changed. */
const ALIKE = 0.35;

const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}_$\s]/gu) ?? [];

/** The changed words of `before` and `after`; `null` when they have too little in common to be the same line. */
export function changedWords(before: string, after: string): readonly [Span[], Span[]] | null {
  const a = wordsOf(before);
  const b = wordsOf(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const keptA = a.map((_, i) => i < head || i >= a.length - tail);
  const keptB = b.map((_, i) => i < head || i >= b.length - tail);
  const m = a.length - head - tail;
  const n = b.length - head - tail;
  if (m > 0 && n > 0 && m <= COMPARED && n <= COMPARED) {
    // The longest common run of words of the middles, by the usual table.
    const width = n + 1;
    const table = new Uint16Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        table[i * width + j] =
          a[head + i] === b[head + j]
            ? table[(i + 1) * width + j + 1]! + 1
            : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    for (let i = 0, j = 0; i < m && j < n;) {
      if (a[head + i] === b[head + j]) keptA[head + i++] = keptB[head + j++] = true;
      else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i++;
      else j++;
    }
  }
  const shared = a.reduce((sum, word, i) => sum + (keptA[i] && word.trim() !== "" ? word.length : 0), 0);
  const longest = Math.max(before.replaceAll(/\s/gu, "").length, after.replaceAll(/\s/gu, "").length);
  if (longest === 0 || shared / longest < ALIKE) return null;
  return [spansOf(a, keptA), spansOf(b, keptB)];
}

/** The words not kept, as spans; blanks alone between two changes do not part them. */
function spansOf(words: readonly string[], kept: readonly boolean[]): Span[] {
  const spans: [number, number][] = [];
  let at = 0;
  let blank = false;
  words.forEach((word, i) => {
    const end = at + word.length;
    if (!kept[i]) {
      const last = spans.at(-1);
      if (last !== undefined && (last[1] === at || blank)) last[1] = end;
      else spans.push([at, end]);
      blank = false;
    } else blank = word.trim() === "" && spans.at(-1)?.[1] === at;
    at = end;
  });
  return spans;
}

/** Each changed line of a view with the one it became, or was: the deletions of a change with the additions after them, in order. */
export function counterparts(lines: readonly ViewLine[]): ReadonlyMap<ViewLine, ViewLine> {
  const other = new Map<ViewLine, ViewLine>();
  for (let i = 0; i < lines.length;) {
    if (lines[i]!.k === " ") {
      i++;
      continue;
    }
    const gone: ViewLine[] = [];
    const come: ViewLine[] = [];
    while (lines[i]?.k === "-") gone.push(lines[i++]!);
    while (lines[i]?.k === "+") come.push(lines[i++]!);
    for (let j = 0; j < Math.min(gone.length, come.length); j++) {
      other.set(gone[j]!, come[j]!);
      other.set(come[j]!, gone[j]!);
    }
  }
  return other;
}
