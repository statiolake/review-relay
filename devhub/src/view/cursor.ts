/** The cursor in the code, the lines selected from it, and the comments on its line. */
import { placed } from "../page/review.js";
import { lineHeight, matchesFound, revealAcross, rows, seenHeight } from "./code.js";
import { listedComments } from "./comments.js";
import { linesSaid } from "./cards.js";
import { openFile, stopFrom, stops } from "./go.js";
import { change, keepPlace, review, state, type Selection } from "./state.js";

/** The lines kept in sight around the cursor. */
const AROUND = 60;

export const hint = (words: string): void => change(() => {
  state.hint = words;
});

/** The lines of the row the cursor is on. */
export function lineAt(key: string | null = state.cursor): Selection | null {
  const row = key === null ? undefined : rows.rows[rows.indexOf(key)];
  if (row?.kind !== "line") return null;
  if (row.right?.n !== undefined) return { side: "new", start: row.right.n, end: row.right.n };
  return { side: "old", start: row.left!.o!, end: row.left!.o! };
}

/** Puts the cursor on a row, the selection the keys began reaching to it. */
export function setCursor(key: string, reveal = true): void {
  change(() => {
    state.cursor = key;
    const line = lineAt(key);
    if (state.visual !== null && line !== null && line.side === state.selection?.side) {
      state.selection = { side: line.side, start: Math.min(state.visual, line.start), end: Math.max(state.visual, line.start) };
    }
  });
  if (reveal) rows.reveal(rows.indexOf(key), AROUND);
  keepPlace();
}

export function move(by: number): void {
  const now = state.cursor === null ? -1 : rows.indexOf(state.cursor);
  if (now < 0) {
    // None yet, or its row is folded away: the first row in sight.
    const first = stopFrom(rows.indexOf(rows.top.key ?? ""), 1) ?? stopFrom(rows.rows.length - 1, -1);
    if (first !== undefined) setCursor(first.key);
    return;
  }
  const way = by < 0 ? -1 : 1;
  let to = now;
  let left = Math.abs(by);
  for (let i = now + way; left > 0 && i >= 0 && i < rows.rows.length; i += way) {
    if (!stops(i)) continue;
    to = i;
    left--;
  }
  if (to !== now) setCursor(rows.rows[to]!.key);
  // At the last line, what stands under it is still to be seen.
  else rows.reveal(way > 0 ? rows.rows.length - 1 : 0, 0);
}

export const moveHalf = (way: 1 | -1): void => move(way * Math.max(1, Math.floor(seenHeight() / 2 / lineHeight())));

export function moveToEnd(way: 1 | -1): void {
  const row = way > 0 ? stopFrom(rows.rows.length - 1, -1) : stopFrom(0, 1);
  if (row !== undefined) setCursor(row.key);
}

/** To the first line of the `by`th change from here. */
export function moveToChange(by: number): void {
  const way = by < 0 ? -1 : 1;
  const starts = rows.rows.flatMap((row, index) => (row.kind === "line" && row.start ? [index] : []));
  const now = state.cursor === null ? rows.indexOf(rows.top.key ?? "") : rows.indexOf(state.cursor);
  // The change the cursor is in begins before it, or where its deleted lines do.
  const landing = (start: number): number => rows.indexOf(stopFrom(start, 1)?.key ?? "");
  const on = way > 0 ? starts.filter((start) => landing(start) > now) : starts.filter((start) => landing(start) < now).reverse();
  const start = on[Math.min(Math.abs(by), on.length) - 1];
  if (start === undefined) {
    hint(way > 0 ? "この先に変更はありません" : "この前に変更はありません");
    return;
  }
  const row = rows.rows[landing(start)];
  if (row !== undefined) setCursor(row.key, false);
  rows.reveal(start, 96, 1 / 5);
}

/** To the match `by` on, round and round. */
export function moveToMatch(by: number): void {
  const matches = matchesFound();
  if (state.find === null || matches.length === 0) {
    if (state.find !== null && state.find.query !== "") hint(`「${state.find.query}」はこのファイルにありません`);
    return;
  }
  const at = (((state.find.at + by) % matches.length) + matches.length) % matches.length;
  change(() => {
    state.find = { query: state.find!.query, at };
  });
  showMatch();
}

export function showMatch(): void {
  const match = state.find === null ? undefined : matchesFound()[state.find.at];
  if (match === undefined) return;
  setCursor(match.key, false);
  rows.reveal(rows.indexOf(match.key), AROUND, 1 / 3);
  revealAcross(match);
}

/** To the next comment listed, or the one before, over the files and round. */
export function moveToComment(way: 1 | -1): void {
  const all = listedComments();
  if (all.length === 0) {
    hint("コメントはありません");
    return;
  }
  const path = state.path ?? "";
  const line = lineAt()?.start ?? 0;
  const after = (one: (typeof all)[number]): number => (one.path === path ? one.start - line : one.path < path ? -1 : 1);
  const on = way > 0 ? all.find((one) => after(one) > 0) : all.findLast((one) => after(one) < 0);
  if (on === undefined) hint(way > 0 ? "最初のコメントに戻りました" : "最後のコメントに戻りました");
  goToComment((on ?? (way > 0 ? all[0]! : all.at(-1)!)).id, false);
}

/** Goes to a comment's lines, the comment shown; `open`, a sent one opened too. */
export function goToComment(id: number, open: boolean): void {
  const comment = review.shown.comments.find((one) => one.id === id);
  if (comment === undefined) return;
  change(() => {
    state.hidden.delete(id);
    if (open) state.opened.add(id);
  });
  const { side, start, end } = placed(comment, review.shown.located);
  openFile(comment.path, { side, start, end });
}

// --- the comments on the cursor's line -------------------------------------------

function commentsHere() {
  const line = lineAt();
  const { drawn } = state;
  if (line === null || drawn === null) return [];
  return review.shown.comments
    .filter((one) => one.path === drawn.view.path)
    .map((one) => placed(one, drawn.located))
    .filter((one) => one.side === line.side && one.start <= line.start && line.start <= one.end)
    .sort((a, b) => a.end - b.end || a.id - b.id);
}

let chosen: ((id: number | null) => void) | null = null;

/** The comment on the cursor's line; of several, the one the person picks by its number. `say`: what is to be done to it. */
export async function commentHere(say: string): Promise<number | null> {
  const here = commentsHere();
  if (here.length === 0) {
    hint("この行にコメントはありません");
    return null;
  }
  if (here.length === 1) return here[0]!.id;
  change(() => {
    for (const one of here) state.hidden.delete(one.id);
    state.picker = { ids: here.map((one) => one.id), at: 0, say };
  });
  revealPicked();
  return new Promise((resolve) => {
    chosen = resolve;
  });
}

function revealPicked(): void {
  const { picker } = state;
  if (picker !== null) rows.reveal(rows.indexOf(`comment ${String(picker.ids[picker.at]!)}`), 24);
}

/** A key while one of several comments is picked: every one is the picker's. */
export function pickerKey(event: KeyboardEvent): void {
  const picker = state.picker!;
  event.preventDefault();
  const done = (id: number | null): void => {
    const resolve = chosen;
    chosen = null;
    change(() => {
      state.picker = null;
    });
    resolve?.(id);
  };
  const by = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[event.key];
  if (event.key === "Escape") done(null);
  else if (event.key === "Enter") done(picker.ids[picker.at]!);
  else if (/^[1-9]$/u.test(event.key)) {
    const id = picker.ids[Number(event.key) - 1];
    if (id !== undefined) done(id);
  } else if (by !== undefined) {
    change(() => {
      state.picker = { ...picker, at: Math.max(0, Math.min(picker.ids.length - 1, picker.at + by)) };
    });
    revealPicked();
  }
}

/** What the page says at the foot of the code: how to pick, what is selected, or what the last press found. */
export function hintSaid(): string | null {
  const { picker, selection, visual, hint: words } = state;
  if (picker !== null) return `${picker.say}コメントを選んでください: 1–${String(picker.ids.length)}、または j / k と Enter。Esc でやめる`;
  if (words !== null) return words;
  if (visual !== null && selection !== null) return `${linesSaid(selection)}を選択中。a でコメント、A で質問、Esc でやめる`;
  return null;
}
