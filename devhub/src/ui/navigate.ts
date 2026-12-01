/**
 * Two-way navigation with the Editor (`editor-extensions.md`, "Two-way
 * navigation with the Editor"): the pure parts. The page's use of them is
 * `review.ts`; the part's registration (the palette's Open Current File, file links) is
 * `index.ts`.
 */
import type { ViewPos } from "@devhub/api";
import type { ViewLine } from "../machine/protocol.js";
import { changeStarts } from "./lines.js";

/** The Editor's current window, as the page sees it. */
export interface EditorAt {
  readonly workspace: string;
  /** The file in the Workspace's folder's own paths (the machine's). */
  readonly file: string;
  /** The primary cursor's line (one-based). */
  readonly line: number;
}

/** `file` as a path under `root` (the core's), else `undefined` when it is outside. */
export function relativeTo(root: string, file: string): string | undefined {
  const base = root.endsWith("/") ? root : `${root}/`;
  return file.startsWith(base) && file.length > base.length ? file.slice(base.length) : undefined;
}

/** `path` under `root`, as the Editor names it. */
export function absoluteIn(root: string, path: string): string {
  return `${root.endsWith("/") ? root.slice(0, -1) : root}/${path}`;
}

/**
 * The line of the file (the new side's) for a place in the drawn view: its
 * own number, else on a deleted line the next line that exists (the last
 * one when none follows), else 1.
 */
export function fileLine(lines: readonly ViewLine[], pos: ViewPos, code: boolean): number {
  if (code) return pos.line;
  if (pos.new !== undefined) return pos.new;
  const at = pos.old === undefined ? -1 : lines.findIndex((line) => line.o === pos.old);
  if (at >= 0) {
    const next = lines.slice(at).find((line) => line.n !== undefined);
    if (next?.n !== undefined) return next.n;
  }
  const last = [...lines].reverse().find((line) => line.n !== undefined);
  return last?.n ?? 1;
}

/** The file's line of the first change: its first added line, else the line after a deletion. */
export function firstChangeLine(lines: readonly ViewLine[]): number {
  const start = changeStarts(lines)[0];
  if (start === undefined) return 1;
  return fileLine(lines, { line: start + 1, column: 1, ...numbers(lines[start]!) }, false);
}

function numbers(line: ViewLine): { new?: number; old?: number } {
  return {
    ...(line.n === undefined ? {} : { new: line.n }),
    ...(line.o === undefined ? {} : { old: line.o }),
  };
}
