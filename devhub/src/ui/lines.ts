/**
 * Pure helpers of the `ui` part over the core's view (`protocol.ts`): a
 * comment's range and quote from the view's lines, the messages to the
 * Agent, and what is still to view.
 */
import type { Comment, ElementComment, ReviewFile, Scope, ViewLine } from "../machine/protocol.js";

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

/**
 * One comment on an element of DevHub's browser as the message carries it:
 * marked as an element, with what finds it again (the page, the selector,
 * the XPath, what it says), then what was said.
 */
export function elementText(comment: ElementComment): string {
  const { element } = comment;
  const said = element.text === "" ? "" : ` "${element.text}"`;
  return [
    `- ブラウザの要素: <${element.tag}>${said}`,
    `  - ページ: ${element.url}${element.title === "" ? "" : ` (${element.title})`}`,
    `  - CSS セレクタ: \`${element.selector}\``,
    `  - XPath: \`${element.xpath}\``,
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

/** A comment on an element sent on its own. */
export function elementMessage(texts: Texts, root: string, comment: ElementComment): string {
  return fill(texts.review_comment, { ROOT: root, COMMENT: elementText(comment) });
}

/** The review: its summary and every pending comment in it, those on lines, then those on elements. */
export function submittedMessage(
  texts: Texts,
  root: string,
  summary: string,
  comments: readonly Comment[],
  elements: readonly ElementComment[],
): string {
  const said = summary.trim();
  return fill(texts.review_submitted, {
    ROOT: root,
    COUNT: String(comments.length + elements.length),
    SUMMARY: said === "" ? "" : `${said}\n\n`,
    COMMENTS: [...comments.map(commentText), ...elements.map(elementText)].join("\n\n"),
  });
}

/** Whether the file is still to view: never marked, or changed since. */
export function toView(file: ReviewFile): boolean {
  return file.viewed !== "viewed";
}

export function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.kind === b.kind &&
    (a.kind !== "revision" || (b.kind === "revision" && a.revision === b.revision))
  );
}
