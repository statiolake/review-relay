/**
 * The file shown, as rows of a diff: the only thing on the page that no
 * part of DevHub's draws. The lines in sight are in the document and no
 * others; the numbers stay where they are and only the code goes sideways,
 * by the scroller's own scrolling; the comments and what is being written
 * stand between the lines.
 */
import type { ViewAnswer, ViewLine } from "../machine/protocol.js";
import { noticeSaid } from "../page/base.js";
import {
  columnsOf,
  keyOf,
  layoutOf,
  linesOf,
  oneSided,
  pieces,
  rowsOf,
  type CardRow,
  type DiffRow,
  type Layout,
  type LineRow,
} from "../page/diff.js";
import { placeKey } from "../page/drafts.js";
import { placed } from "../page/review.js";
import { changedWords, counterparts, type Span } from "../page/words.js";
import { COLOURS, type Draft } from "../ui/frame.js";
import { cardOf, cardSig, type Card } from "./cards.js";
import { byId, el, icon } from "./dom.js";
import { keysOf } from "./keys.js";
import { Rows, type Row } from "./rows.js";
import { colours, review, state, type Selection } from "./state.js";

/** Side by side, each side has at least this much room, or there is one column. */
const SIDE = 440;
/** A longer line is cut: no one reads it, and it holds up everything. */
const LONGEST_LINE = 4000;

type CodeRow = DiffRow<Card> & Row;

/** A match of what is searched for: its row, its line, and where in it. */
export interface Found {
  readonly key: string;
  readonly line: ViewLine;
  readonly from: number;
  readonly to: number;
}

let scroller!: HTMLElement;
let track!: HTMLElement;
let body!: HTMLElement;
export let rows!: Rows<CodeRow>;

/** The code's sizes, as the Editor's font gives them: a row's height, a column's width. */
const face = { line: 20, column: 8 };

let view: ViewAnswer | null = null;
/** Counts the views drawn: rows of two views are never the same, whatever their keys. */
let drawing = 0;
let layout: Layout = "inline";
let lines: readonly LineRow[] = [];
let others: ReadonlyMap<ViewLine, ViewLine> = new Map();
let longest = 0;
let words = new WeakMap<ViewLine, readonly Span[]>();
let marks: ReadonlyMap<string, "pending" | "sent"> = new Map();
let matches: readonly Found[] = [];
let foundIn: ReadonlyMap<string, readonly Found[]> = new Map();
let searched = "";
/** What the rows were made from. */
let made = { how: "", what: "" };

export const matchesFound = (): readonly Found[] => matches;
export const lineHeight = (): number => face.line;
export const seenHeight = (): number => scroller.clientHeight;

export function setUpCode(): void {
  scroller = byId("code");
  track = byId("code-track");
  body = byId("code-body");
  // Heard before the rows are drawn: asked after, it would lay them out at once.
  let across = 0;
  scroller.addEventListener("scroll", () => {
    if (scroller.scrollLeft === across) return;
    across = scroller.scrollLeft;
    body.style.setProperty("--x", `${String(-across)}px`);
  }, { passive: true });
  rows = new Rows<CodeRow>({ scroller, track, body, sig: rowSig, make: rowOf });
}

/** Takes the code's face now and whenever it is another: the Editor's font, or its size, was changed. */
export function measureFace(changed: () => void): void {
  const probe = byId("probe");
  const take = (): boolean => {
    const box = probe.getBoundingClientRect();
    // The Editor's row: DevHub's line height on a whole pixel. It comes here
    // as a rounded ratio, which may bring a half just under itself.
    const line = Math.round(box.height + 0.05);
    const column = box.width / 100;
    if (box.width === 0 || (line === face.line && column === face.column)) return false;
    face.line = line;
    face.column = column;
    body.style.setProperty("--line", `${String(line)}px`);
    return true;
  };
  probe.textContent = "0".repeat(100);
  take();
  new ResizeObserver(() => {
    if (take()) changed();
  }).observe(probe);
}

const codeWidth = (): number =>
  state.pixels - (state.listBeside ? state.filesWidth : 0) - (state.beside ? state.commentsWidth : 0);

/** Whether the file shown can be laid out side by side here. */
export function canSplit(): boolean {
  return state.drawn !== null && state.drawn.view.changed && !oneSided(state.drawn.view) && codeWidth() >= 2 * SIDE;
}

/** Draws the file's view as the state has it. */
export function drawCode(): void {
  const { drawn } = state;
  if (drawn === null) {
    if (view !== null) rows.set([], { moves: false, hold: false });
    view = null;
    made = { how: "", what: "" };
    return;
  }
  const { wrap, layout: wanted } = review.shown.snapshot;
  const chosen = layoutOf(drawn.view, canSplit() ? wanted : "inline");
  const other = view !== drawn.view;
  if (other || layout !== chosen) {
    view = drawn.view;
    layout = chosen;
    drawing++;
    lines = linesOf(view, layout);
    let most = 0;
    for (const line of view.lines) most = Math.max(most, line.n ?? 0, line.o ?? 0);
    body.style.setProperty("--digits", String(Math.max(3, String(most).length)));
    body.dataset.layout = layout;
    if (other) {
      others = counterparts(view.lines);
      words = new WeakMap();
      longest = 0;
      for (const line of view.lines) longest = Math.max(longest, columnsOf(line.t.slice(0, LONGEST_LINE)));
    }
  }
  body.toggleAttribute("data-wrap", wrap);
  search();

  const comments = review.shown.comments
    .filter((one) => one.path === drawn.view.path)
    .map((one) => ({ ...placed(one, drawn.located), edited: review.drafts.text({ kind: "edit", id: one.id }) !== "" }));
  const writing = state.composer === null ? "" : placeKey(state.composer);
  const here = ({ place }: Draft): boolean => place.kind === "lines" && place.path === drawn.view.path && placeKey(place) !== writing;
  const drafts = review.drafts.all.filter(here);
  const dropped = state.dropped.filter(here);
  const how = JSON.stringify([drawing, wrap, face.line]);
  const places = (list: readonly Draft[]): readonly string[] => list.map((one) => placeKey(one.place));
  const what = JSON.stringify([comments, writing, places(drafts), places(dropped), [...state.hidden], state.shown.size, searched]);
  if (how !== made.how || what !== made.what) {
    const moves = how === made.how;
    made = { how, what };
    rows.set(placeRows(drawn.view, comments, drafts, dropped, wrap), { moves, hold: !other });
  } else rows.draw();
  // As wide as the longest line needs: what is more than is seen is scrolled to.
  const over = wrap ? 0 : Math.max(0, Math.ceil((longest + 2) * face.column) - room());
  track.style.width = over === 0 ? "100%" : `calc(100% + ${String(over)}px)`;
}

/** The width there is for a side's code: the sheet's, after the numbers and the sign. */
function room(): number {
  const digits = Number(body.style.getPropertyValue("--digits")) + 2;
  const before = layout === "inline" ? 2 * digits + 2 : digits;
  return (layout === "split" ? body.clientWidth / 2 : body.clientWidth) - before * face.column;
}

type Shown = ReturnType<typeof placed> & { readonly edited: boolean };

function placeRows(of: ViewAnswer, comments: readonly Shown[], drafts: readonly Draft[], dropped: readonly Draft[], wrap: boolean): CodeRow[] {
  const known = new Set(lines.map((row) => row.key));
  // A line both sides have goes by its new number; the old one finds it too.
  const byOld = new Map(lines.flatMap((row) => (row.left?.o === undefined ? [] : [[row.left.o, row.key] as const])));
  const keyAt = (side: "new" | "old", line: number): string | undefined => {
    if (side === "new") return known.has(keyOf("new", line)) ? keyOf("new", line) : undefined;
    // Its old numbers are the whole diff's, not those of what changed since it was viewed.
    return of.sinceReview ? undefined : byOld.get(line);
  };
  const under = new Map<string, CardRow<Card>[]>();
  const pinned = new Set<string>();
  const outside: CardRow<Card>[] = [];
  const marked = new Map<string, "pending" | "sent">();
  const stand = (at: Selection, card: CardRow<Card> | null, mark: "pending" | "sent" | null): void => {
    const last = keyAt(at.side, at.end);
    if (last === undefined) {
      if (card !== null) outside.push(card);
      return;
    }
    for (let line = at.start; line <= at.end; line++) {
      const key = keyAt(at.side, line);
      if (key === undefined) continue;
      pinned.add(key);
      if (mark !== null && marked.get(key) !== "pending") marked.set(key, mark);
    }
    if (card !== null) under.set(last, [...(under.get(last) ?? []), card]);
  };
  for (const comment of comments) {
    const card: CardRow<Card> | null = state.hidden.has(comment.id)
      ? null
      : { kind: "card", key: `comment ${String(comment.id)}`, card: { what: "comment", comment } };
    stand(comment, card, comment.state === "sent" ? "sent" : "pending");
  }
  for (const [list, what] of [[drafts, "draft"], [dropped, "dropped"]] as const) {
    for (const { place } of list) {
      if (place.kind === "lines") stand(place, { kind: "card", key: `${what} ${placeKey(place)}`, card: { what, place } }, null);
    }
  }
  const { composer } = state;
  if (composer?.kind === "lines" && composer.path === of.path) {
    stand(composer, { kind: "card", key: `composer ${placeKey(composer)}`, card: { what: "composer", place: composer } }, null);
  }
  marks = marked;
  const drawn: CodeRow[] = [];
  const notice = noticeSaid(of);
  if (notice !== null) drawn.push({ kind: "card", key: "notice", card: { what: "notice", text: notice } });
  const height = { line: face.line, fold: Math.max(28, face.line) };
  for (const row of rowsOf<Card>(lines, {
    folds: of.changed && lines.some((line) => line.changed),
    shown: (line) => pinned.has(line.key) || state.shown.has(line.key) || foundIn.has(line.key),
    after: (line) => under.get(line.key) ?? [],
  })) {
    drawn.push(row.kind === "card" || (row.kind === "line" && wrap) ? row : { ...row, height: height[row.kind] });
  }
  if (outside.length > 0) drawn.push({ kind: "card", key: "outside", card: { what: "outside" } }, ...outside);
  if (of.lines.length > 0) drawn.push({ kind: "card", key: "end", card: { what: "end" } });
  return drawn;
}

// --- what is searched for -------------------------------------------------------

function search(): void {
  const query = state.find?.query.toLowerCase() ?? "";
  const now = `${String(drawing)} ${query}`;
  if (now === searched) return;
  searched = now;
  const all: Found[] = [];
  const by = new Map<string, Found[]>();
  if (query !== "") {
    for (const row of lines) {
      for (const line of new Set([row.left, row.right])) {
        if (line === undefined) continue;
        const text = line.t.toLowerCase();
        for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) {
          const one = { key: row.key, line, from: at, to: at + query.length };
          all.push(one);
          const there = by.get(row.key);
          if (there === undefined) by.set(row.key, [one]);
          else there.push(one);
        }
      }
    }
  }
  matches = all;
  foundIn = by;
}

/** Scrolls sideways as far as shows a match. */
export function revealAcross(one: Found): void {
  const from = columnsOf(one.line.t.slice(0, one.from)) * face.column;
  const to = columnsOf(one.line.t.slice(0, one.to)) * face.column;
  if (from < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, from - room() / 3);
  else if (to > scroller.scrollLeft + room() - face.column * 2) scroller.scrollLeft = to - room() * (2 / 3);
}

// --- a row ---------------------------------------------------------------------

/** Whether the row has a line of `range`. */
function within(row: LineRow, range: Selection | null): boolean {
  if (range === null) return false;
  const line = range.side === "new" ? row.right?.n : row.left?.o;
  return line !== undefined && line >= range.start && line <= range.end;
}

const current = (): Found | undefined => (state.find === null ? undefined : matches[state.find.at]);

function rowSig(row: CodeRow): string {
  if (row.kind === "card") return cardSig(row.card);
  const cursor = state.cursor === row.key;
  if (row.kind === "fold") return `${String(drawing)} ${String(cursor)} ${String(row.hides.length)}`;
  const here = foundIn.get(row.key);
  return [
    drawing,
    cursor,
    within(row, state.selection),
    within(row, state.arrived),
    marks.get(row.key),
    colours.of(view!) !== undefined,
    here === undefined ? "" : `${searched} ${current()?.key === row.key ? String(state.find!.at) : ""}`,
  ].join(" ");
}

function rowOf(row: CodeRow): HTMLElement {
  if (row.kind === "card") return cardOf(row.card);
  const cursor = state.cursor === row.key;
  if (row.kind === "fold") {
    return el("div", { class: "fold", "data-cursor": cursor },
      el("button", { class: "dh-hit", "data-do": "unfold", "data-arg": row.key, tabindex: -1, title: `変更のない行を表示 (${keysOf("unfold")})` },
        icon("unfold"), `変更のない ${String(row.hides.length)} 行`));
  }
  const { left, right } = row;
  const number = (line: ViewLine | undefined, side: "new" | "old", takes: boolean): HTMLElement => {
    const n = side === "new" ? line?.n : line?.o;
    const pressed = takes && n !== undefined;
    return el("span", {
      class: "num",
      "data-kind": kindOf(line),
      "data-line": pressed && n,
      "data-side": pressed && side,
      title: pressed && `この行にコメント (${keysOf("comment")})。ドラッグで範囲`,
    }, n === undefined ? "" : String(n));
  };
  const code = (line: ViewLine | undefined): HTMLElement =>
    el("span", { class: "code", "data-kind": kindOf(line) }, line !== undefined && el("span", { class: "text dh-selectable" }, ...textOf(row.key, line)));
  const line = right ?? left!;
  const cells =
    layout === "plain"
      ? [right === undefined ? number(left, "old", true) : number(right, "new", true), code(line)]
      : layout === "inline"
        ? [
            number(left, "old", line.k === "-"),
            number(right, "new", true),
            el("span", { class: "sign", "data-kind": kindOf(line) }, line.k === " " ? "" : line.k === "-" ? "−" : "+"),
            code(line),
          ]
        : [number(left, "old", left?.k === "-"), code(left), number(right, "new", true), code(right)];
  return el("div", {
    class: "line",
    "data-cursor": cursor,
    "data-selected": within(row, state.selection),
    "data-arrived": within(row, state.arrived),
    "data-mark": marks.get(row.key),
  }, ...cells);
}

const kindOf = (line: ViewLine | undefined): string | false =>
  line === undefined ? "none" : line.k === "+" ? "added" : line.k === "-" ? "removed" : false;

type Named = [from: number, to: number, name: string];

function textOf(key: string, line: ViewLine): (HTMLElement | string)[] {
  const text = line.t.slice(0, LONGEST_LINE);
  const coloured: Named[] = [];
  let at = 0;
  const runs = colours.of(view!)?.get(line) ?? [];
  for (let i = 0; i < runs.length; i += 2) {
    const end = at + runs[i]!;
    if (runs[i + 1] !== 0) coloured.push([at, end, `c-${COLOURS[runs[i + 1]!]!}`]);
    at = end;
  }
  const changed = wordsOf(line).map(([from, to]): Named => [from, to, "changed"]);
  const found = (foundIn.get(key) ?? [])
    .filter((one) => one.line === line)
    .map((one): Named => [one.from, one.to, one === current() ? "match current" : "match"]);
  const parts = pieces(text.length, [coloured, changed, found]).map(({ from, to, names }) =>
    names.length === 0 ? text.slice(from, to) : el("span", { class: names.join(" ") }, text.slice(from, to)),
  );
  if (line.t.length > LONGEST_LINE) parts.push(el("span", { class: "cut" }, `… あと ${String(line.t.length - LONGEST_LINE)} 文字`));
  return parts;
}

/** What changed in a changed line, against the one it became or was: worked out as the line comes into sight. */
function wordsOf(line: ViewLine): readonly Span[] {
  const known = words.get(line);
  if (known !== undefined) return known;
  const other = others.get(line);
  if (other === undefined || line.t.length > LONGEST_LINE || other.t.length > LONGEST_LINE) return [];
  const [before, after] = line.k === "-" ? [line, other] : [other, line];
  const spans = changedWords(before.t, after.t) ?? [[], []];
  words.set(before, spans[0]);
  words.set(after, spans[1]);
  return words.get(line)!;
}
