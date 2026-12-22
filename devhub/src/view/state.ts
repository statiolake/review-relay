/**
 * What the page shows: the review (`src/page/review.ts`, what the part says
 * and what was pressed since) and where the person is in it. Everything is
 * drawn from these two, by the one `draw`: whoever changes the state does it
 * in `change`, and the page is as it says before the next thing happens.
 */
import type { ViewAnswer } from "../machine/protocol.js";
import { Colours } from "../page/colours.js";
import type { Side } from "../page/diff.js";
import { Review, type Shown } from "../page/review.js";
import type { Draft, Kept, Left, Place } from "../ui/frame.js";
import { ask, Refusal } from "./part.js";

/** How the page is laid out, by its own width: one column of two levels, the file with its lists over it, or the lists beside it. */
export type Width = "one" | "middle" | "wide";

export interface Selection {
  readonly side: Side;
  readonly start: number;
  readonly end: number;
}

/** A view as it is drawn: what is changed in the file since is offered, never put in its place. */
export interface Drawn {
  readonly key: string;
  /** The content it is of (`Review.contentKey`). */
  readonly content: string;
  readonly view: ViewAnswer;
  /** Where the comments' lines are in it. */
  readonly located: Shown["located"];
}

export interface State {
  /** The part has said the review: before that there is nothing to press. */
  ready: boolean;
  /** Why it could not be read. */
  refused: string | null;
  /** The page's width in pixels, measured once for each it has. */
  pixels: number;
  width: Width;
  /** Whether the comments have a column of their own. */
  beside: boolean;
  /** Whether the list of files has. */
  listBeside: boolean;

  /** The file shown, or being read. */
  path: string | null;
  level: Kept["level"];
  drawn: Drawn | null;
  /** The view being read, by its key. */
  reading: string | null;
  /** Why the file could not be read. */
  unreadable: string | null;
  /** The row of the diff the cursor is on, by its key. */
  cursor: string | null;
  selection: Selection | null;
  /** The line a selection by the keys began on. */
  visual: number | null;
  /** The lines just gone to, which say so for a moment. */
  arrived: Selection | null;
  /** The lines shown though they are far from a change. */
  shown: Set<string>;
  left: Map<string, Left>;

  /** The comments folded away, and the sent ones opened. */
  hidden: Set<number>;
  opened: Set<number>;
  /** What is written now; what is written elsewhere is a draft. */
  composer: Place | null;
  /** Choosing one of several comments by its number. */
  picker: { readonly ids: readonly number[]; readonly at: number; readonly say: string } | null;
  find: { readonly query: string; readonly at: number } | null;
  /** What the last press found there was nothing to do about, until the next one. */
  hint: string | null;
  /** The drafts thrown away, which can be had back while the page is open. */
  dropped: readonly Draft[];
  summary: string;

  closed: Set<string>;
  filter: Kept["filter"];
  /** Whether each list is wanted beside the file, where there is room for it. */
  column: boolean;
  list: boolean;
  filesWidth: number;
  commentsWidth: number;
}

export const state: State = {
  ready: false,
  refused: null,
  pixels: 0,
  width: "wide",
  beside: false,
  listBeside: true,
  path: null,
  level: "files",
  drawn: null,
  reading: null,
  unreadable: null,
  cursor: null,
  selection: null,
  visual: null,
  arrived: null,
  shown: new Set(),
  left: new Map(),
  hidden: new Set(),
  opened: new Set(),
  composer: null,
  picker: null,
  find: null,
  hint: null,
  dropped: [],
  summary: "",
  closed: new Set(),
  filter: "all",
  column: true,
  list: true,
  filesWidth: 240,
  commentsWidth: 300,
};

let drawPage: () => void = () => undefined;
let changing = 0;

/** What draws the page from the state, and what becomes of a request nothing waits for. */
export function drawnBy(draw: () => void): void {
  drawPage = draw;
}

/** Changes the state, and draws it once whatever it changes in turn. */
export function change<T>(how: () => T): T {
  changing++;
  try {
    return how();
  } finally {
    changing--;
    if (changing === 0) drawPage();
  }
}

export const review = new Review(ask, () => change(() => undefined), (error) => said(error));
export const colours = new Colours(ask);

/** A sentence for the person over DevHub, as its own notices are (`ui.notify`). */
export function say(level: "info" | "warning" | "error", text: string): void {
  ask("say", { level, text }).catch((error: unknown) => {
    reportError(error);
  });
}

/** A refusal is said; anything else is a fault of the page's, which DevHub says over the frame. */
export function said(error: unknown): void {
  if (error instanceof Refusal) say("error", error.message);
  else reportError(error);
}

/** Runs what a press asks for: refused, it is said. */
export function run(what: Promise<unknown>): void {
  what.catch(said);
}

/** Takes down where the file shown is left (`go.ts`). */
let leaving: () => void = () => undefined;
export function leftBy(leave: () => void): void {
  leaving = leave;
}

const KEPT_AFTER = 400;
/** The files whose places are kept. */
const LEFT_KEPT = 60;
let keeping: ReturnType<typeof setTimeout> | undefined;
let kept = "";

function place(): Kept {
  return {
    path: state.path,
    level: state.level,
    left: [...state.left].slice(-LEFT_KEPT),
    closed: [...state.closed],
    filter: state.filter,
    column: state.column,
    list: state.list,
    filesWidth: state.filesWidth,
    commentsWidth: state.commentsWidth,
  };
}

export function restore(place: Kept | null): void {
  if (place === null) return;
  const { left, closed, ...rest } = place;
  Object.assign(state, rest);
  state.left = new Map(left);
  state.closed = new Set(closed);
  kept = JSON.stringify(place);
}

/** Has the part keep where the person is, once they rest there: a page opened again is there. */
export function keepPlace(now = false): void {
  clearTimeout(keeping);
  const keep = (): void => {
    leaving();
    const next = place();
    const text = JSON.stringify(next);
    if (!state.ready || text === kept) return;
    kept = text;
    run(ask("place", { place: next as never }));
  };
  if (now) keep();
  else keeping = setTimeout(keep, KEPT_AFTER);
}
