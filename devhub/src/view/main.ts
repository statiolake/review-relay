/**
 * The page's start: what it hears from the part, from the person's hands and
 * from its own size, and the one `draw` that makes the page what the state
 * says.
 */
import "/.devhub/parts.js";
import type { FrameEvent, Hello } from "../ui/frame.js";
import { drawBars, drawFind } from "./bars.js";
import { setUpChooser } from "./chooser.js";
import { drawCode, measureFace, rows, setUpCode } from "./code.js";
import { find, perform } from "./commands.js";
import { drawComments } from "./comments.js";
import { lineAt, pickerKey, setCursor } from "./cursor.js";
import { drawDialog, setUpDialog } from "./dialogs.js";
import { byId, draw as drawIn, el } from "./dom.js";
import { drawFiles, setUpFiles } from "./files.js";
import { follow, keepLeft, openFile } from "./go.js";
import { commandAt, isDone } from "./keys.js";
import { layOut, setUpLayout } from "./layout.js";
import { ask, listen, Refusal } from "./part.js";
import { change, drawnBy, keepPlace, leftBy, restore, review, said, state } from "./state.js";
import { leaveWriting, typed, write, writeHere } from "./writing.js";

function draw(): void {
  byId("page").hidden = !state.ready;
  byId("starting").hidden = state.ready;
  if (!state.ready) {
    drawIn(byId("starting"), String(state.refused), () => [
      state.refused === null
        ? el("dh-wait", { label: "レビューを読み込み中…" })
        : el("dh-failure", { heading: "レビューを開けませんでした", message: state.refused },
            el("div", { class: "dh-empty-actions dh-answers" }, el("button", { class: "dh-button", id: "again" }, "もう一度読む"))),
    ]);
    return;
  }
  layOut();
  follow();
  drawFiles();
  drawComments();
  drawBars();
  drawCode();
  drawFind();
  drawDialog();
}

// --- what the part says -----------------------------------------------------------

/** The element picked last whose composer was opened. */
let picked = "";

function takePicked(): void {
  const { picked: element } = review.shown.snapshot;
  const key = JSON.stringify(element);
  if (key === picked) return;
  picked = key;
  if (element !== null) write({ kind: "element", element });
}

function told(event: FrameEvent): void {
  // Told before the page has begun, it is in the answer the page waits for.
  if (!state.ready) {
    // Refused when it asked, and the part can read the review now: asked again.
    if (state.refused !== null && event.type === "snapshot") again();
    return;
  }
  if (event.type === "open") {
    openFile(event.path, { side: "new", start: event.line, end: event.line });
    return;
  }
  if (event.type === "snapshot") {
    review.snapshot(event.snapshot);
    takePicked();
  } else review.files(event);
}

async function begin(): Promise<void> {
  try {
    const hello = (await ask("hello")) as unknown as Hello;
    byId("page").hidden = false;
    setUpLayout();
    change(() => {
      restore(hello.place);
      state.summary = hello.writing.summary;
      state.ready = true;
      review.hello(hello);
    });
    takePicked();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    change(() => {
      state.refused = error.message;
    });
  }
}

/** Asks for the review again, after it was refused. */
function again(): void {
  change(() => {
    state.refused = null;
  });
  void begin();
}

// --- the person's hands --------------------------------------------------------------

function onClick(event: MouseEvent): void {
  const target = event.target as Element;
  if (target.closest("#again") !== null) {
    again();
    return;
  }
  const pressed = target.closest<HTMLElement>("[data-do]");
  if (pressed !== null) {
    if (pressed.matches(":disabled, [aria-disabled=true]")) return;
    // A mark is drawn from the review, never turned by the platform.
    if (pressed.localName === "label") event.preventDefault();
    perform(pressed.dataset.do!, pressed.dataset.arg);
    return;
  }
  const line = target.closest(".line");
  if (line !== null && (getSelection()?.isCollapsed ?? true)) setCursor(rows.keyOf(line)!, false);
}

/** Choosing lines by their numbers: a press on one comments on it, and drawn over others, on all of them. */
function chooseLines(event: PointerEvent): void {
  const number = (event.target as Element).closest<HTMLElement>(".num[data-line]");
  if (number === null || event.button !== 0) return;
  event.preventDefault();
  const side = number.dataset.side as "new" | "old";
  const line = Number(number.dataset.line);
  const { selection } = state;
  const from = event.shiftKey && selection?.side === side ? (line < selection.start ? selection.end : selection.start) : event.shiftKey && lineAt()?.side === side ? lineAt()!.start : line;
  const reach = (to: number): void =>
    change(() => {
      state.visual = null;
      state.selection = { side, start: Math.min(from, to), end: Math.max(from, to) };
    });
  reach(line);
  const scroller = byId("code");
  let y = event.clientY;
  let pushing = 0;
  const over = (): void => {
    const box = scroller.getBoundingClientRect();
    const inside = Math.max(box.top, Math.min(y, box.bottom - 1));
    const row = rows.rows[rows.at(inside - box.top + scroller.scrollTop)];
    if (row?.kind !== "line") return;
    const to = side === "new" ? row.right?.n : row.left?.o;
    if (to !== undefined) reach(to);
  };
  const push = (): void => {
    const box = scroller.getBoundingClientRect();
    const by = y < box.top + 24 ? y - box.top - 24 : y > box.bottom - 24 ? y - box.bottom + 24 : 0;
    if (by !== 0) {
      scroller.scrollTop += by / 3;
      over();
    }
    pushing = requestAnimationFrame(push);
  };
  pushing = requestAnimationFrame(push);
  const moved = (move: PointerEvent): void => {
    y = move.clientY;
    over();
  };
  const done = (end: Event): void => {
    cancelAnimationFrame(pushing);
    removeEventListener("pointermove", moved);
    removeEventListener("pointerup", done);
    removeEventListener("pointercancel", done);
    if (end.type === "pointerup") writeHere("comment");
  };
  addEventListener("pointermove", moved);
  addEventListener("pointerup", done);
  addEventListener("pointercancel", done);
}

const isWords = (target: Element): boolean => target.matches("textarea, input:not([type=checkbox])");

function onKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || !state.ready) return;
  const target = event.target as Element;
  if (state.picker !== null) {
    pickerKey(event);
    return;
  }
  if (target.matches("[data-writes]")) {
    if (isDone(event)) perform("submitWriting");
    else if (event.key === "Escape") leaveWriting();
    else return;
    event.preventDefault();
    return;
  }
  // What stands over the page has its keys to itself.
  if (document.querySelector("dialog[open], [role=menu]:popover-open") !== null) return;
  if (target.id === "find-field") {
    if (event.key === "Enter") perform("acceptFind");
    else if (event.key === "Escape") perform("closeFind");
    else return;
    event.preventDefault();
    return;
  }
  if (isWords(target)) return;
  if (event.key === "Escape") {
    // A list over the page closes by the platform's own Escape.
    if (document.querySelector(":popover-open") === null) perform("escape");
    return;
  }
  // A control pressed by its own keys, and a list moved in, are theirs.
  const plain = !event.ctrlKey && !event.metaKey;
  if (plain && ["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key) && target.closest("button, [role=option], [role=treeitem], dh-splitter") !== null) return;
  const asked = commandAt(event);
  if (asked === null) return;
  event.preventDefault();
  if (asked !== "taken") perform(asked.id, "", asked.count);
}

/** The Workspace's Agents come and go while the person is elsewhere, and nothing says so: asked as they come back. */
function seekAgents(): void {
  if (state.ready) review.agents().catch(said);
}

function listenToPerson(): void {
  document.addEventListener("click", onClick);
  document.addEventListener("keydown", onKey);
  byId("code").addEventListener("pointerdown", chooseLines);
  document.addEventListener("input", (event) => {
    const field = event.target as HTMLInputElement;
    if (field.matches("[data-writes]")) typed(field.value);
    else if (field.id === "find-field") find(field.value);
  });
  byId("code").addEventListener("scroll", () => keepPlace(), { passive: true });
  // What had the keys when they left the page. A page that is not shown takes
  // them from it, and the words typed on coming back would be commands.
  let keyed: HTMLElement | null = null;
  document.addEventListener("focusin", (event) => {
    keyed = event.target as HTMLElement;
  });
  // A press on nothing that takes keys leaves them with nothing.
  document.addEventListener("click", () => {
    keyed = document.activeElement as HTMLElement;
  });
  addEventListener("focus", () => {
    if (document.activeElement === document.body && keyed?.isConnected === true) keyed.focus({ preventScroll: true });
    seekAgents();
  });
  document.documentElement.addEventListener("pointerenter", seekAgents);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden || !state.ready) return;
    review.drafts.flush();
    keepPlace(true);
  });
}

drawnBy(draw);
leftBy(keepLeft);
setUpCode();
setUpFiles();
setUpDialog();
setUpChooser();
listenToPerson();
listen(told);
measureFace(() => {
  if (state.ready) change(() => rows.redraw());
});
draw();
void begin();
