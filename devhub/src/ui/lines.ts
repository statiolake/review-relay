/**
 * Pure helpers of the `ui` part over the core's view (`protocol.ts`): the
 * two sides a `diffView` draws, a comment's range from the view's
 * positions, the messages to the Agent, and the list's order.
 */
import type { ViewPos } from "@devhub/api";
import type { Comment, FileStatus, ReviewFile, Scope, ViewLine } from "../machine/protocol.js";

/** The old side's text (unchanged and deleted lines) and the new side's (unchanged and added). */
export function sides(lines: readonly ViewLine[]): { old: string; new: string } {
  const old: string[] = [];
  const now: string[] = [];
  for (const line of lines) {
    if (line.k !== "+") old.push(line.t);
    if (line.k !== "-") now.push(line.t);
  }
  return { old: joined(old), new: joined(now) };
}

function joined(lines: readonly string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * The index in `lines` of a place in the drawn view: by its new side's
 * number, else its old side's (an inline diff gives both where a line has
 * them), else, in a `codeView`, by the line itself (every line is the new
 * side's then).
 */
export function lineIndex(lines: readonly ViewLine[], pos: ViewPos, code: boolean): number {
  const index = code
    ? lines.findIndex((line) => line.n === pos.line)
    : pos.new !== undefined
      ? lines.findIndex((line) => line.n === pos.new)
      : pos.old !== undefined
        ? lines.findIndex((line) => line.o === pos.old)
        : -1;
  if (index < 0) throw new Error(`line ${String(pos.line)} of the view is not in the file`);
  return index;
}

/** What a comment is on: a side and its numbers, and the lines quoted as a diff. */
export interface Range {
  readonly side: "new" | "old";
  readonly start: number;
  readonly end: number;
  readonly quote: string;
}

/** The lines from `from` to `to` (either order): on the new side when any of them has a new number. */
export function rangeOf(lines: readonly ViewLine[], from: number, to: number): Range {
  const low = Math.max(0, Math.min(from, to));
  const high = Math.min(lines.length - 1, Math.max(from, to));
  const picked = lines.slice(low, high + 1);
  if (picked.length === 0) throw new Error("no lines are chosen");
  const quote = picked.map((line) => `${line.k}${line.t}`).join("\n");
  const onNew = picked.flatMap((line) => (line.n === undefined ? [] : [line.n]));
  if (onNew.length > 0) return { side: "new", start: onNew[0]!, end: onNew.at(-1)!, quote };
  const onOld = picked.flatMap((line) => (line.o === undefined ? [] : [line.o]));
  return { side: "old", start: onOld[0]!, end: onOld.at(-1)!, quote };
}

export function rangeLabel(comment: Pick<Comment, "path" | "side" | "start" | "end">): string {
  const lines =
    comment.start === comment.end
      ? String(comment.start)
      : `${String(comment.start)}-${String(comment.end)}`;
  return `${comment.path}:${lines}${comment.side === "old" ? " (削除側)" : ""}`;
}

/** One comment as the message carries it: its range, the lines quoted as a diff, what was said. */
export function commentText(comment: Comment): string {
  const fence = comment.quote.includes("```") ? "````" : "```";
  return [
    `- ${rangeLabel(comment)}`,
    `${fence}diff`,
    comment.quote,
    fence,
    comment.body.trim(),
  ].join("\n");
}

/** The extension's settings that word the messages (`manifest.json`). */
export interface Texts {
  readonly review_comment: string;
  readonly review_submitted: string;
  readonly review_question: string;
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{([A-Z]+)\}/gu, (whole, name: string) => values[name] ?? whole);
}

/** A comment or a question sent on its own. */
export function commentMessage(texts: Texts, root: string, comment: Comment): string {
  return fill(comment.kind === "question" ? texts.review_question : texts.review_comment, {
    ROOT: root,
    COMMENT: commentText(comment),
  });
}

/** The review: its summary and every pending comment in it. */
export function submittedMessage(
  texts: Texts,
  root: string,
  summary: string,
  comments: readonly Comment[],
): string {
  const said = summary.trim();
  return fill(texts.review_submitted, {
    ROOT: root,
    COUNT: String(comments.length),
    SUMMARY: said === "" ? "" : `${said}\n\n`,
    COMMENTS: comments.map(commentText).join("\n\n"),
  });
}

export const STATUS_WORD: Readonly<Record<FileStatus, string>> = {
  A: "追加",
  M: "変更",
  D: "削除",
  R: "名前変更",
  C: "コピー",
  T: "種別変更",
  U: "競合",
};

/** The file's status as the list says it; an untracked file is 未追跡. */
export function statusWord(file: ReviewFile): string {
  return file.untracked === true ? "未追跡" : STATUS_WORD[file.status];
}

/** Whether the file is still to view: never marked, or changed since. */
export function toView(file: ReviewFile): boolean {
  return file.viewed !== "viewed";
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The paths in the order the list draws them (`std/pages`' tree model):
 * as paths, sorted; as a tree, each folder's folders before its files,
 * each sorted by name.
 */
export function listOrder(paths: readonly string[], mode: "tree" | "paths"): string[] {
  if (mode === "paths") return [...paths].sort(compare);
  return [...paths].sort((a, b) => {
    const x = a.split("/");
    const y = b.split("/");
    for (let i = 0; ; i += 1) {
      const xFile = i === x.length - 1;
      const yFile = i === y.length - 1;
      if (x[i] !== y[i] || xFile || yFile) {
        if (xFile !== yFile) return xFile ? 1 : -1;
        return compare(x[i]!, y[i]!);
      }
    }
  });
}

/** The indices in `lines` where a run of changed lines starts. */
export function changeStarts(lines: readonly ViewLine[]): number[] {
  const starts: number[] = [];
  lines.forEach((line, index) => {
    if (line.k !== " " && (index === 0 || lines[index - 1]!.k === " ")) starts.push(index);
  });
  return starts;
}

/** The scope as the toolbar names it. */
export function scopeName(scope: Scope): string {
  return scope.kind === "branch"
    ? "ブランチ"
    : scope.kind === "uncommitted"
      ? "未コミット"
      : `指定 ${scope.revision}`;
}

export function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.kind === b.kind &&
    (a.kind !== "revision" || (b.kind === "revision" && a.revision === b.revision))
  );
}
