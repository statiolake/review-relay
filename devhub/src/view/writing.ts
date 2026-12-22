/** Writing a comment: where, keeping the words, and adding or sending them. The words are the drafts' (`src/page/drafts.ts`); the field only shows them. */
import type { Json } from "@devhub/api";
import { placeKey } from "../page/drafts.js";
import { placed } from "../page/review.js";
import type { Place } from "../ui/frame.js";
import { saidAt, writtenAt } from "./cards.js";
import { rows } from "./code.js";
import { goToComment, lineAt } from "./cursor.js";
import { byId } from "./dom.js";
import { openFile } from "./go.js";
import { ask } from "./part.js";
import { change, review, run, say, state, type Selection } from "./state.js";

const field = (): HTMLTextAreaElement | null => document.querySelector<HTMLTextAreaElement>("textarea[data-writes]");

/** Opens the composer at `place`, with what was written there; what is written elsewhere stays there as a draft. */
export function write(place: Place): void {
  change(() => {
    state.composer = place;
    state.visual = null;
    state.dropped = state.dropped.filter((one) => placeKey(one.place) !== placeKey(place));
    if (place.kind === "edit") {
      state.hidden.delete(place.id);
      state.filter = state.filter === "sent" ? "all" : state.filter;
    }
    if (place.kind === "lines") state.selection = { side: place.side, start: place.start, end: place.end };
  });
  if (place.kind === "element" || (place.kind === "edit" && !review.shown.comments.some((one) => one.id === place.id))) showComments();
  else {
    const key = place.kind === "lines" ? `composer ${placeKey(place)}` : `comment ${String(place.id)}`;
    rows.reveal(rows.indexOf(key), 24);
  }
  const words = field();
  words?.focus({ preventScroll: true });
  words?.setSelectionRange(words.value.length, words.value.length);
}

/** A comment, or a question, on the lines selected, else on the cursor's. */
export function writeHere(kind: "comment" | "question", at: Selection | null = state.selection ?? lineAt()): void {
  if (at === null || state.drawn === null) return;
  write({ kind: "lines", path: state.drawn.view.path, ...at, ask: kind });
}

/** One more comment on a comment's lines. */
export function reply(id: number): void {
  const comment = review.shown.comments.find((one) => one.id === id);
  if (comment === undefined || state.drawn === null) return;
  const { side, start, end } = placed(comment, state.drawn.located);
  write({ kind: "lines", path: comment.path, side, start, end, ask: "comment" });
}

export async function editComment(id: number): Promise<void> {
  if (review.shown.comments.some((one) => one.id === id)) {
    goToComment(id, true);
    await shown(review.shown.comments.find((one) => one.id === id)!.path);
  }
  write({ kind: "edit", id });
}

/** Goes on with a draft where it was being written. */
export async function resume(key: string): Promise<void> {
  const draft = review.drafts.all.find((one) => placeKey(one.place) === key);
  if (draft === undefined) return;
  const { place } = draft;
  if (place.kind === "lines" && state.drawn?.view.path !== place.path) {
    openFile(place.path, { side: place.side, start: place.start, end: place.end });
    await shown(place.path);
  }
  write(place);
}

/** Until the file is on screen, or another is wanted. */
async function shown(path: string): Promise<void> {
  while (state.path === path && state.reading !== null) await new Promise((resolve) => requestAnimationFrame(resolve));
}

/** What is typed is kept as it is typed; what a comment says already is nothing written. */
export function typed(text: string): void {
  const { composer } = state;
  if (composer === null) return;
  change(() => review.drafts.write(composer, text === saidAt(composer) ? "" : text));
}

/** Leaves the composer; what is written stays there. */
export function leaveWriting(): void {
  const { composer } = state;
  const focused = field() === document.activeElement;
  change(() => {
    state.composer = null;
    state.selection = null;
  });
  // An element nothing is written about is picked no longer.
  if (composer?.kind === "element" && review.shown.snapshot.picked !== null && writtenAt(composer) === "") run(review.dropPicked());
  if (focused) byId("code").focus({ preventScroll: true });
  review.drafts.flush();
}

export function dropWriting(): void {
  const { composer } = state;
  if (composer === null) return;
  dropDraft(placeKey(composer));
  leaveWriting();
}

/** Throws a draft away; it can be had back where it was. */
export function dropDraft(key: string): void {
  const draft = review.drafts.all.find((one) => placeKey(one.place) === key);
  if (draft === undefined) return;
  change(() => {
    if (draft.place.kind === "lines") state.dropped = [...state.dropped, draft];
    review.drafts.write(draft.place, "");
  });
}

export function undrop(key: string): void {
  const draft = state.dropped.find((one) => placeKey(one.place) === key);
  if (draft === undefined) return;
  change(() => {
    state.dropped = state.dropped.filter((one) => one !== draft);
    review.drafts.putBack(draft.place, draft.text);
  });
}

/** Adds what is written to the review, saves it over the comment edited, or sends it: drawn so at once, and back where it was written when it is refused. */
export async function submitWriting(): Promise<void> {
  const { composer, drawn } = state;
  if (composer === null || writtenAt(composer).trim() === "") return;
  const asked = change(() => {
    state.composer = null;
    state.selection = null;
    return review.submit(composer, drawn?.view);
  });
  byId("code").focus({ preventScroll: true });
  const to = await asked;
  if (to !== null) say("info", `${to} に送りました。`);
}

// --- the overall comment ---------------------------------------------------------

let telling: ReturnType<typeof setTimeout> | undefined;

export function summed(text: string): void {
  change(() => {
    state.summary = text;
  });
  clearTimeout(telling);
  telling = setTimeout(tellSummary, 300);
}

export function tellSummary(): void {
  clearTimeout(telling);
  if (telling === undefined) return;
  telling = undefined;
  run(ask("summary", { text: state.summary } as Record<string, Json>));
}

// --- the list of comments ----------------------------------------------------------

/** Brings the comments into sight: beside the code where there is room, else over it. */
export function showComments(): void {
  if (state.beside) return;
  const list = byId("comments");
  const source = [...document.querySelectorAll<HTMLElement>('[popovertarget="comments"]')].find((one) => one.checkVisibility());
  if (!list.matches(":popover-open")) (list.showPopover as (options?: { source: HTMLElement }) => void).call(list, source && { source });
}
