/**
 * Pure helpers of the `ui` part over the core's view (`protocol.ts`): a
 * comment's range and quote from the view's lines, the messages to the
 * Agent, and what is still to view.
 */
import type { Comment, ElementComment, ReviewFile, Scope, ViewLine } from "../machine/protocol.js";

/** What a comment is on: a side and its numbers, the lines quoted as a diff, and the lines of that side around them. */
export type Range = Pick<Comment, "side" | "start" | "end" | "quote" | "before" | "after">;

/** How many lines around a comment's are kept with it (`Comment.before`). */
const AROUND = 3;

/** The lines from `from` to `to` (either order): on the new side when any of them has a new number. */
export function rangeOf(lines: readonly ViewLine[], from: number, to: number): Range {
  const low = Math.max(0, Math.min(from, to));
  const high = Math.min(lines.length - 1, Math.max(from, to));
  const picked = lines.slice(low, high + 1);
  if (picked.length === 0) throw new Error("no lines are chosen");
  const quote = picked.map((line) => `${line.k}${line.t}`).join("\n");
  const side = picked.some((line) => line.n !== undefined) ? "new" : "old";
  const on = side === "new" ? "n" : "o";
  const numbers = picked.flatMap((line) => line[on] ?? []);
  const texts = (from: number, by: 1 | -1): string[] => {
    const found: string[] = [];
    for (let i = from; found.length < AROUND && lines[i] !== undefined; i += by) {
      if (lines[i]![on] !== undefined) found.push(lines[i]!.t);
    }
    return by === 1 ? found : found.reverse();
  };
  return { side, start: numbers[0]!, end: numbers.at(-1)!, quote, before: texts(low - 1, -1), after: texts(high + 1, 1) };
}

export function rangeLabel(comment: Pick<Comment, "path" | "side" | "start" | "end">): string {
  const lines =
    comment.start === comment.end
      ? String(comment.start)
      : `${String(comment.start)}-${String(comment.end)}`;
  return `${comment.path}:${lines}${comment.side === "old" ? " (削除側)" : ""}`;
}

/** One comment as the message carries it: its range, the lines quoted as a diff, what was said. */
export function commentText(comment: Comment, outdated = false): string {
  const fence = comment.quote.includes("```") ? "````" : "```";
  return [
    `- ${rangeLabel(comment)}${outdated ? " (書いたあとに変わった行)" : ""}`,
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

/** The review: its summary and every pending comment in it, those on lines (at `outdated`, the ones whose lines are gone), then those on elements. */
export function submittedMessage(
  texts: Texts,
  root: string,
  summary: string,
  comments: readonly Comment[],
  elements: readonly ElementComment[],
  outdated: ReadonlySet<number> = new Set(),
): string {
  const said = summary.trim();
  return fill(texts.review_submitted, {
    ROOT: root,
    COUNT: String(comments.length + elements.length),
    SUMMARY: said === "" ? "" : `${said}\n\n`,
    COMMENTS: [...comments.map((one) => commentText(one, outdated.has(one.id))), ...elements.map(elementText)].join("\n\n"),
  });
}

/** Whether the file is still to view: never marked, or changed since. */
export function toView(file: ReviewFile): boolean {
  return file.viewed !== "viewed";
}

export function sameScope(a: Scope, b: Scope): boolean {
  return a.kind === b.kind;
}
