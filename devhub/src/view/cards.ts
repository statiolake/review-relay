/**
 * What stands between the lines of the code, and in the list of comments:
 * a comment, what is being written, what was written and left.
 */
import type { CommentShown, ElementShown } from "../page/review.js";
import { placeKey } from "../page/drafts.js";
import { ordered } from "../page/tree.js";
import type { Place } from "../ui/frame.js";
import { el, icon, pathOf } from "./dom.js";
import { DONE, keysOf, titled } from "./keys.js";
import { review, state } from "./state.js";

export type LinesPlace = Extract<Place, { kind: "lines" }>;
type Commented = CommentShown & { readonly outdated?: boolean; readonly edited?: boolean };

export type Card =
  | { readonly what: "comment"; readonly comment: Commented }
  | { readonly what: "draft" | "dropped" | "composer"; readonly place: LinesPlace }
  | { readonly what: "notice"; readonly text: string }
  | { readonly what: "outside" }
  | { readonly what: "end" };

// --- how a comment is said ------------------------------------------------------

/** Each state of a comment as DevHub's marks draw it. */
const STATE = {
  pending: { status: "held", word: "保留中" },
  sending: { status: "working", word: "送信中" },
  sent: { status: "done", word: "送信済み" },
} as const;

export const stateMark = (one: Pick<CommentShown, "state">, worded = false): HTMLElement =>
  el("dh-status", { status: STATE[one.state].status, word: STATE[one.state].word, worded });

export function linesSaid({ side, start, end }: Pick<LinesPlace, "side" | "start" | "end">): string {
  return `${side === "old" ? "削除された " : ""}${start === end ? `${String(start)} 行` : `${String(start)}–${String(end)} 行`}`;
}

export function timeSaid(ms: number): string {
  const date = new Date(ms);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date().toDateString() ? time : `${String(date.getMonth() + 1)}/${String(date.getDate())} ${time}`;
}

const firstLine = (text: string): string => text.trim().split("\n")[0]!;

export const action = (command: string, arg: string | number, name: string, glyph: string, keys?: string): HTMLElement =>
  el("button", {
    class: "dh-icon-button", "data-size": "small", "data-do": command, "data-arg": arg,
    title: keys === undefined ? name : `${name} (${keys})`, "aria-label": name,
  }, icon(glyph));

// --- what is being written --------------------------------------------------------

/** What `place`'s words are written over: a comment's own, when it is edited. */
export function saidAt(place: Place): string {
  if (place.kind !== "edit") return "";
  const { comments, elements } = review.shown;
  return [...comments, ...elements].find((one) => one.id === place.id)?.body ?? "";
}

export const writtenAt = (place: Place): string => review.drafts.text(place) || saidAt(place);

function submitWords(place: Place): string {
  if (place.kind === "edit") return "保存";
  if (place.kind === "lines" && place.ask === "question") return "質問を送る";
  return review.shown.snapshot.mode === "review" ? "レビューに追加" : "送る";
}

const PLACEHOLDER = { comment: "Agent に見てほしいこと", question: "この行について聞きたいこと", element: "この要素について Agent に見てほしいこと" };

/** The one composer, where it is written: under its lines, or in the list for an element. */
export function composerOf(place: Place, title: string | null): HTMLElement {
  const empty = review.drafts.text(place).trim() === "";
  const field = el("textarea", {
    class: "dh-field", "data-size": "panel", id: `writes ${placeKey(place)}`, "data-writes": true, spellcheck: "false", rows: 2,
    "aria-label": title ?? "コメント",
    placeholder: place.kind === "lines" ? PLACEHOLDER[place.ask] : PLACEHOLDER[place.kind === "element" ? "element" : "comment"],
  }) as HTMLTextAreaElement;
  field.value = writtenAt(place);
  return el("div", { class: "composer" },
    title !== null && el("div", { class: "dh-caption" }, title),
    field,
    el("div", { class: "dh-answers" },
      el("button", { class: "dh-button", "data-kind": "quiet", "data-do": "dropWriting", title: "書いたものを捨てる" }, "やめる"),
      el("button", { class: "dh-button", "data-kind": "primary", "data-do": "submitWriting", disabled: empty, title: `${submitWords(place)} (${DONE})。Esc で閉じても下書きは残る` }, submitWords(place))));
}

export const composerSig = (place: Place): string =>
  `${placeKey(place)} ${submitWords(place)} ${String(review.drafts.text(place).trim() === "")}`;

// --- the cards between the lines ----------------------------------------------------

const isEdited = (id: number): boolean => state.composer?.kind === "edit" && state.composer.id === id;
const isOpen = (one: CommentShown): boolean => one.state !== "sent" || state.opened.has(one.id) || isEdited(one.id);

export function cardSig(card: Card): string {
  switch (card.what) {
    case "comment": {
      const { comment } = card;
      const edited = isEdited(comment.id) ? composerSig({ kind: "edit", id: comment.id }) : "";
      const { picker } = state;
      return JSON.stringify([comment, isOpen(comment), edited, picker?.ids.includes(comment.id) && picker]);
    }
    case "composer":
      return composerSig(card.place);
    case "draft":
      return `${placeKey(card.place)} ${firstLine(review.drafts.text(card.place))}`;
    case "dropped":
      return placeKey(card.place);
    case "end": {
      const next = nextFile();
      return `end ${next?.path ?? ""} ${String(review.file(state.path)?.viewed === "viewed")}`;
    }
    default:
      return JSON.stringify(card);
  }
}

const nextFile = () => {
  const files = ordered(review.shown.files, review.shown.snapshot);
  return files[files.findIndex((file) => file.path === state.drawn?.view.path) + 1];
};

export function cardOf(card: Card): HTMLElement {
  switch (card.what) {
    case "comment":
      return between(commentCard(card.comment));
    case "composer":
      return between(el("div", { class: "dh-card" },
        composerOf(card.place, `${linesSaid(card.place)}への${card.place.ask === "question" ? "質問 (すぐ送る)" : "コメント"}`)));
    case "draft": {
      const words = firstLine(review.drafts.text(card.place));
      return between(el("div", { class: "dh-card thread", "data-folded": true },
        el("div", { class: "thread-head" },
          el("button", { class: "dh-hit thread-open", "data-do": "resume", "data-arg": placeKey(card.place), title: "続きを書く" },
            icon("edit"), el("span", {}, "下書き"), el("span", { class: "dh-caption" }, linesSaid(card.place)), el("span", { class: "preview" }, words)),
          action("dropDraft", placeKey(card.place), "下書きを捨てる", "trash"))));
    }
    case "dropped":
      return between(el("div", { class: "dh-card thread", "data-folded": true },
        el("div", { class: "thread-head" },
          el("span", { class: "thread-open dh-message" }, "下書きを捨てました。"),
          el("button", { class: "dh-button", "data-kind": "quiet", "data-size": "small", "data-do": "undrop", "data-arg": placeKey(card.place) }, "元に戻す"))));
    case "notice":
      return el("p", { class: "between dh-message" }, card.text);
    case "outside":
      return el("p", { class: "between dh-caption" }, "いま見えている差分にない行へのコメント");
    case "end": {
      const next = nextFile();
      return el("div", { class: "between end" },
        el("span", { class: "dh-caption" }, "ここまで"),
        next !== undefined && el("button", { class: "dh-button", "data-kind": "quiet", "data-do": "nextFile", title: titled("nextFile", next.path) }, "次: ", pathOf(next.path)));
    }
  }
}

const between = (card: HTMLElement): HTMLElement => el("div", { class: "between" }, card);

function commentCard(comment: Commented): HTMLElement {
  const { id } = comment;
  const open = isOpen(comment);
  const folds = comment.state === "sent";
  const { picker } = state;
  const number = picker?.ids.indexOf(id) ?? -1;
  const head = [
    folds && el("span", { class: "dh-twisty", "data-open": open }),
    stateMark(comment, open),
    comment.kind === "question" && el("span", { class: "dh-flag" }, "質問"),
    el("span", { class: "dh-caption" }, `${linesSaid(comment)}${comment.sentAt === undefined ? "" : ` · ${timeSaid(comment.sentAt)}`}`),
    comment.outdated === true && el("span", { class: "dh-flag", "data-tone": "warning", title: "この行は、コメントを書いたあとに変わりました" }, "行が変わりました"),
    !open && el("span", { class: "preview" }, firstLine(comment.body)),
  ];
  return el("div", { class: "dh-card thread", "data-comment": id, "data-folded": !open, "data-picked": number >= 0 && number === picker!.at },
    el("div", { class: "thread-head" },
      number >= 0 && el("kbd", { class: "dh-keycap" }, String(number + 1)),
      folds
        ? el("button", { class: "dh-hit thread-open", "data-do": "toggleComment", "data-arg": id, "aria-expanded": open, title: open ? `畳む (${keysOf("close")})` : `開く (${keysOf("open")})` }, ...head)
        : el("span", { class: "thread-open" }, ...head),
      comment.arriving === undefined && open && [
        action("reply", id, "同じ行にもう一つコメント", "reply"),
        comment.state === "pending" && action("editComment", id, "編集", "edit", keysOf("edit")),
        action("deleteComment", id, "削除", "trash", keysOf("delete")),
      ]),
    open && (isEdited(id)
      ? composerOf({ kind: "edit", id }, null)
      : el("div", { class: "thread-body dh-selectable" }, comment.body)),
    open && !isEdited(id) && comment.edited === true && el("button", { class: "dh-button", "data-kind": "quiet", "data-size": "small", "data-do": "editComment", "data-arg": id }, "編集の続きを書く"));
}

/** What an element of a page is, in a line: what it says, else its tag. */
export const elementSaid = ({ element }: Pick<ElementShown, "element">): string =>
  element.text === "" ? `<${element.tag}>` : `「${element.text}」 <${element.tag}>`;
