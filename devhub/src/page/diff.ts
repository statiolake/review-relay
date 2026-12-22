/**
 * A file's view as the rows it is drawn in: its lines in one column or side
 * by side, the runs without a change folded, and where the comments, what is
 * being written and the notices stand between them. No DOM: what draws it
 * is given the rows.
 */
import type { ViewAnswer, ViewLine } from "../machine/protocol.js";

/** Unchanged lines kept around each change. */
const CONTEXT = 3;

export type Side = "new" | "old";

export interface LineRow {
  readonly kind: "line";
  /** `n12`, or `o7` for a line only the old side has: what the cursor and the places are kept by. */
  readonly key: string;
  readonly left?: ViewLine;
  readonly right?: ViewLine;
  readonly changed: boolean;
  /** The first row of a change. */
  readonly start: boolean;
}

export interface FoldRow {
  readonly kind: "fold";
  readonly key: string;
  /** The lines it hides, by their keys. */
  readonly hides: readonly string[];
}

/** Anything that stands between lines: `key` says what. */
export interface CardRow<C> {
  readonly kind: "card";
  readonly key: string;
  readonly card: C;
}

export type DiffRow<C> = LineRow | FoldRow | CardRow<C>;

/** How a view is laid out: `plain`, one column of numbers and the code, for a file as it is and for one that has a single side, whatever the layout chosen. */
export type Layout = "plain" | "inline" | "split";

export function oneSided(view: ViewAnswer): boolean {
  return !view.lines.some((line) => line.k !== "+") || !view.lines.some((line) => line.k !== "-");
}

export function layoutOf(view: ViewAnswer, chosen: "inline" | "split"): Layout {
  return !view.changed || oneSided(view) ? "plain" : chosen;
}

export const keyOf = (side: Side, line: number): string => `${side === "new" ? "n" : "o"}${String(line)}`;

/** Every line of the view as a row. */
export function linesOf(view: ViewAnswer, layout: Layout): LineRow[] {
  const rows: LineRow[] = [];
  let changing = false;
  const add = (left: ViewLine | undefined, right: ViewLine | undefined): void => {
    const changed = left?.k === "-" || right?.k === "+";
    rows.push({
      kind: "line",
      key: right?.n === undefined ? keyOf("old", left!.o!) : keyOf("new", right.n),
      ...(left === undefined ? {} : { left }),
      ...(right === undefined ? {} : { right }),
      changed,
      start: changed && !changing,
    });
    changing = changed;
  };
  const { lines } = view;
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (line.k === " ") {
      add(line, line);
      i++;
    } else if (layout !== "split") {
      if (line.k === "-") add(line, undefined);
      else add(undefined, line);
      i++;
    } else {
      const gone: ViewLine[] = [];
      const come: ViewLine[] = [];
      while (lines[i]?.k === "-") gone.push(lines[i++]!);
      while (lines[i]?.k === "+") come.push(lines[i++]!);
      for (let j = 0; j < Math.max(gone.length, come.length); j++) add(gone[j], come[j]);
    }
  }
  return rows;
}

/**
 * The rows there are to see: the changes with some lines around them, the
 * lines in `shown`, and what `after` has under a line; the rest is folds.
 */
export function rowsOf<C>(
  lines: readonly LineRow[],
  options: {
    readonly folds: boolean;
    readonly shown: (row: LineRow) => boolean;
    readonly after: (row: LineRow) => readonly CardRow<C>[];
  },
): DiffRow<C>[] {
  const seen = new Uint8Array(lines.length);
  if (!options.folds) seen.fill(1);
  else {
    lines.forEach((row, i) => {
      if (row.changed) seen.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1);
      else if (options.shown(row)) seen[i] = 1;
    });
  }
  const rows: DiffRow<C>[] = [];
  for (let i = 0; i < lines.length;) {
    let end = i;
    while (end < lines.length && seen[end] === 0) end++;
    // A run of one or two lines takes no more room than its fold.
    if (end - i > 2) {
      rows.push({ kind: "fold", key: `f${lines[i]!.key}`, hides: lines.slice(i, end).map((row) => row.key) });
      i = end;
      continue;
    }
    for (end = Math.max(end, i + 1); i < end; i++) rows.push(lines[i]!, ...options.after(lines[i]!));
  }
  return rows;
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\ud83c-\ud83e][\udc00-\udfff]/gu;
export const TAB = 4;

/** How many columns a text takes in the code's face, tabs and full-width letters counted as they are drawn. */
export function columnsOf(text: string): number {
  if (/^[\x20-\x7e]*$/u.test(text)) return text.length;
  let columns = text.length + (text.match(WIDE)?.filter((one) => one.length === 1).length ?? 0);
  if (text.includes("\t")) {
    let at = 0;
    let more = 0;
    for (const part of text.split("\t").slice(0, -1)) {
      at += part.length;
      const to = TAB - (at % TAB);
      more += to - 1;
      at += to;
    }
    columns += more;
  }
  return columns;
}

/** A text's pieces with what lies over each: colours, changed words, what was searched for. The layers' spans are each in order. */
export function pieces(
  length: number,
  layers: readonly (readonly (readonly [from: number, to: number, name: string])[])[],
): { readonly from: number; readonly to: number; readonly names: readonly string[] }[] {
  const edges = new Set([0, length]);
  for (const layer of layers) {
    for (const [from, to] of layer) {
      if (from < length) edges.add(from);
      if (to < length) edges.add(to);
    }
  }
  const sorted = [...edges].sort((a, b) => a - b);
  const at = layers.map(() => 0);
  const found: { from: number; to: number; names: string[] }[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const from = sorted[i]!;
    const names: string[] = [];
    layers.forEach((layer, k) => {
      while (at[k]! < layer.length && layer[at[k]!]![1] <= from) at[k]!++;
      const span = layer[at[k]!];
      if (span !== undefined && span[0] <= from && span[2] !== "") names.push(span[2]);
    });
    found.push({ from, to: sorted[i + 1]!, names });
  }
  return found;
}
