/**
 * Going to a file, and to a place in it. What is on screen stays until the
 * next file is read; and what is read is never put in the place of what the
 * person is reading unless they asked for it: a file that changed meanwhile
 * says so (`newer`).
 */
import { ordered } from "../page/tree.js";
import type { ReviewFile } from "../machine/protocol.js";
import { rows, seenHeight } from "./code.js";
import { keyOf } from "../page/diff.js";
import { Refusal } from "./part.js";
import { change, colours, keepPlace, review, state, type Selection } from "./state.js";

/** Colours that are here this soon come with the text; else they come after it. */
const COLOURS_WITHIN = 60;

/** What is asked for: the view of the file as it is now, and in it these lines. */
const wanted: { now: boolean; at: Selection | null; first: boolean } = { now: false, at: null, first: false };

/** The file shown is not as the diff has it now, and the person has not asked to see that. */
export function newer(): "changed" | "gone" | null {
  const { drawn, path } = state;
  if (drawn === null || drawn.view.path !== path || drawn.content === review.contentKey(path)) return null;
  return review.file(path) === undefined && drawn.view.changed ? "gone" : "changed";
}

/** Shows a file; `at`, the lines to go to. Without them, a file seen before is where it was left. */
export function openFile(path: string, at: Selection | null = null): void {
  const hidden = seenHeight() === 0;
  change(() => {
    state.level = "file";
    if (state.path !== path) {
      keepLeft();
      state.path = path;
      state.selection = null;
      state.visual = null;
      state.find = null;
      if (state.composer?.kind === "lines" || (state.composer?.kind === "edit" && review.shown.comments.some((one) => one.id === composerId()))) state.composer = null;
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) state.closed.delete(path.slice(0, i));
    }
    wanted.at = at;
    wanted.now = true;
  });
  if ((at !== null || hidden) && state.drawn?.view.path === path && state.reading === null) land();
  keepPlace();
}

const composerId = (): number => (state.composer?.kind === "edit" ? state.composer.id : -1);

/** Has the file shown as the diff has it now, once that is read; `rechoose`, another diff is, which may not have the file. */
export function refresh(rechoose = false): void {
  wanted.now = true;
  wanted.first ||= rechoose;
  change(() => undefined);
}

/** Where the file shown is left, for coming back to it. */
export function keepLeft(): void {
  const { drawn } = state;
  if (drawn === null || drawn.view.path !== state.path || state.reading !== null || seenHeight() === 0) return;
  const { key, offset } = rows.top;
  state.left.delete(drawn.view.path);
  state.left.set(drawn.view.path, { top: key, offset, cursor: state.cursor });
}

/** The first thing to look at: a text not viewed yet. */
function firstFile(): ReviewFile | undefined {
  const files = ordered(review.shown.files, review.shown.snapshot);
  const unviewed = files.filter((file) => file.viewed !== "viewed");
  return unviewed.find((file) => file.added !== undefined) ?? unviewed[0] ?? files[0] ?? review.shown.files[0];
}

/** Has what should be on screen read, as the state is now: part of drawing the page. */
export function follow(): void {
  const { shown } = review;
  if (!shown.unread && shown.error === null) {
    const gone = wanted.first && review.file(state.path) === undefined;
    if (state.path === null || gone) {
      const first = firstFile()?.path ?? null;
      if (first !== state.path) {
        state.path = first;
        state.composer = null;
        wanted.at = null;
      }
      wanted.now = true;
    }
    wanted.first = false;
  }
  const { path, drawn } = state;
  if (path === null) {
    state.drawn = null;
    state.reading = null;
    return;
  }
  if (drawn?.view.path === path && drawn.content === review.contentKey(path) && drawn.located !== shown.located) {
    state.drawn = { ...drawn, located: shown.located };
  }
  if (shown.unread || shown.error !== null) return;
  if (!wanted.now && drawn?.view.path === path) return;
  wanted.now = false;
  const key = review.viewKey(path);
  if (drawn?.key === key) {
    state.reading = null;
    state.unreadable = null;
    return;
  }
  if (state.reading === key) return;
  state.reading = key;
  state.unreadable = null;
  void read(path, key);
}

async function read(path: string, key: string): Promise<void> {
  const content = review.contentKey(path);
  try {
    const view = review.view(path) ?? (await review.readView(path));
    const coloured = colours.read(view);
    coloured.then(() => change(() => undefined), reportError);
    if (colours.of(view) === undefined) await Promise.race([coloured.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, COLOURS_WITHIN))]);
    if (state.reading !== key) return;
    const other = state.drawn?.view.path !== path;
    const top = other ? null : rows.top;
    change(() => {
      state.drawn = { key, content, view, located: review.shown.located };
      state.reading = null;
      if (!other) return;
      state.cursor = null;
      state.selection = null;
      state.shown = new Set();
    });
    if (other || wanted.at !== null) land();
    else if (top !== null) rows.restore(top);
    setTimeout(() => {
      if (state.path === path) void review.readBeside(path);
    }, 150);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (state.reading !== key) return;
    change(() => {
      state.reading = null;
      state.unreadable = error.message;
      if (state.drawn?.view.path !== path) state.drawn = null;
    });
  }
}

/** Goes to what was asked for in the file now on screen, else to where it was left, else to its first change. */
function land(): void {
  const { drawn } = state;
  if (drawn === null) return;
  const { at } = wanted;
  wanted.at = null;
  if (at !== null) {
    showLines(at);
    return;
  }
  const left = state.left.get(drawn.view.path);
  if (left !== undefined && left.top !== null && rows.indexOf(left.top) >= 0) {
    change(() => {
      state.cursor = left.cursor;
    });
    rows.restore({ key: left.top, offset: left.offset });
    return;
  }
  const first = Math.max(0, rows.rows.findIndex((row) => row.kind === "line" && row.changed));
  change(() => {
    state.cursor = stopFrom(first, 1)?.key ?? null;
  });
  rows.restore({ key: rows.rows[first]?.key ?? null, offset: seenHeight() / 5 });
}

let arrivedFor: ReturnType<typeof setTimeout> | undefined;

/** Brings lines into sight, the cursor on the first, and has them say so for a moment. */
export function showLines(at: Selection): void {
  const { drawn } = state;
  if (drawn === null) return;
  const keyAt = (line: number): string | undefined => {
    if (at.side === "new") return keyOf("new", line);
    const old = drawn.view.lines.find((one) => one.o === line);
    return old === undefined ? undefined : old.n === undefined ? oldKey(line) : keyOf("new", old.n);
  };
  change(() => {
    state.visual = null;
    state.selection = null;
    for (let line = at.start; line <= at.end; line++) {
      const key = keyAt(line);
      if (key !== undefined && rows.indexOf(key) < 0) state.shown.add(key);
    }
    state.arrived = at;
    state.cursor = keyAt(at.start) ?? state.cursor;
  });
  const key = keyAt(at.start);
  const index = key === undefined ? -1 : rows.indexOf(key);
  if (index >= 0) rows.reveal(index, 96, 1 / 3);
  clearTimeout(arrivedFor);
  arrivedFor = setTimeout(() => change(() => (state.arrived = null)), 1200);
}

/** A deleted line's row: its own, or side by side that of the line it became. */
function oldKey(line: number): string {
  const row = rows.rows.find((one) => one.kind === "line" && one.left?.o === line);
  return row?.key ?? keyOf("old", line);
}

/** Whether the cursor stops on a row: a line there is now, a fold; and in a file that is gone, its lines. */
export function stops(index: number): boolean {
  const row = rows.rows[index];
  if (row === undefined || row.kind === "card") return false;
  return row.kind === "fold" || row.right !== undefined || state.drawn?.view.status === "D";
}

/** The first row from `index` on (`by`: which way) that the cursor stops on. */
export function stopFrom(index: number, by: 1 | -1) {
  for (let i = index; i >= 0 && i < rows.rows.length; i += by) if (stops(i)) return rows.rows[i];
  return undefined;
}
