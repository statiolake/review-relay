/** The list of the diff's files, as a tree or as paths, and what is said in its place when it is empty. */
import { listed, rowsOf as fileRows, type Row as FileRow } from "../page/tree.js";
import { byId, draw, el, pathOf } from "./dom.js";
import { titled } from "./keys.js";
import { Rows, type Row } from "./rows.js";
import { change, review, run, state } from "./state.js";
import { openFile } from "./go.js";

type TreeRow = FileRow & Row;

const ROW = 28;

export const STATUS: Readonly<Record<string, string>> = {
  A: "追加", M: "変更", D: "削除", R: "名前変更", C: "コピー", T: "種別変更", U: "競合",
};

let tree!: HTMLElement;
let rows!: Rows<TreeRow>;
let made: { readonly files: unknown; readonly how: string } | null = null;
let comments = new Map<string, { all: number; pending: number }>();
/** The row the keys are on. */
let at: string | null = null;
/** The file last brought into sight. */
let revealed: string | null = null;

export function setUpFiles(): void {
  tree = byId("tree");
  rows = new Rows<TreeRow>({ scroller: tree, track: byId("tree-track"), body: byId("tree-body"), sig, make });
  tree.addEventListener("keydown", onKey);
  tree.addEventListener("focusin", (event) => {
    const key = rows.keyOf(event.target as Element);
    if (key !== null) at = key;
  });
}

const keyOfFile = (path: string): string => `file ${path}`;

export function drawFiles(): void {
  const { shown } = review;
  const { snapshot, files } = shown;
  comments = new Map();
  for (const one of shown.comments) {
    const there = comments.get(one.path) ?? { all: 0, pending: 0 };
    comments.set(one.path, { all: there.all + 1, pending: there.pending + (one.state === "sent" ? 0 : 1) });
  }
  const how = JSON.stringify([snapshot.scope, snapshot.list, snapshot.onlyUnviewed, [...state.closed]]);
  if (made === null || made.files !== files || made.how !== how) {
    const moves = made !== null && files.length > 0 && rows.rows.length > 0;
    made = { files, how };
    rows.set(fileRows(files, snapshot, state.closed).map((row) => ({ ...row, key: `${row.kind} ${row.path}`, height: ROW })), { moves, hold: true });
  } else rows.draw();
  if (state.path !== revealed && state.path !== null && tree.clientHeight > 0) {
    const index = rows.indexOf(keyOfFile(state.path));
    if (index >= 0) {
      rows.reveal(index, 2 * ROW);
      revealed = state.path;
    }
  }
  const empty = rows.rows.length > 0 || shown.error !== null || files.length === 0 ? "" : "viewed";
  draw(byId("tree-cover"), `${empty}${String(shown.unread && shown.error === null)}`, () => [
    empty !== "" && el("dh-empty", { heading: "すべて確認済み", message: "未確認のファイルはありません。" },
      el("div", { class: "dh-empty-actions dh-answers" },
        el("button", { class: "dh-button", "data-do": "onlyUnviewed", title: titled("onlyUnviewed") }, "すべてのファイルを見る"))),
    shown.unread && shown.error === null && el("dh-wait", { label: "変更されたファイルを読み込み中…" }),
  ]);
}

function sig(row: TreeRow): string {
  return JSON.stringify([row, row.path === state.path && row.kind === "file", comments.get(row.path), stop() === row.key]);
}

/** The row Tab lands on: where the keys were, else the file shown, else the first. */
function stop(): string | undefined {
  if (at !== null && rows.indexOf(at) >= 0) return at;
  const shown = state.path === null ? -1 : rows.indexOf(keyOfFile(state.path));
  return rows.rows[Math.max(0, shown)]?.key;
}

function make(row: TreeRow): HTMLElement {
  const file = row.kind === "file" ? row.file : null;
  const viewed = file === null ? (row as FileRow & { kind: "dir" }).viewed : file.viewed === "viewed" ? 1 : 0;
  const total = file === null ? (row as FileRow & { kind: "dir" }).files : 1;
  const done = viewed === total;
  const there = file === null ? undefined : comments.get(file.path);
  return el("div", {
    class: "dh-row file",
    role: "treeitem",
    "aria-level": row.depth + 1,
    "aria-expanded": row.kind === "dir" && String(row.open),
    "aria-selected": file !== null && String(file.path === state.path),
    "data-do": file === null ? "toggleFolder" : "openFile",
    "data-arg": row.path,
    "data-viewed": done,
    tabindex: stop() === row.key ? 0 : -1,
    style: `--level: ${String(row.depth)}`,
    title: file?.oldPath === undefined ? row.path : `${file.oldPath} → ${file.path}`,
  },
  el("span", { class: "dh-twisty", "data-leaf": file !== null, "data-open": row.kind === "dir" && row.open }),
  el("label", { class: "mark", "data-do": "mark", "data-arg": row.key, title: file === null ? `${String(viewed)} / ${String(total)} 件を確認済み` : titled("viewed", done ? "確認済み" : "確認済みにする") },
    el("input", { type: "checkbox", class: "dh-checkbox", tabindex: -1, checked: done, "data-some": !done && viewed > 0, "aria-label": "確認済み" })),
  el("span", { class: "dh-row-text" }, el("span", { class: "dh-row-title" }, row.name === row.path && file !== null ? pathOf(row.path) : row.name)),
  there !== undefined && el("span", { class: "dh-badge", "data-tone": there.pending > 0 && "attention", title: `コメント ${String(there.all)} 件、保留中 ${String(there.pending)} 件` }, String(there.all)),
  file !== null && el("span", {
    class: "letter", "data-status": file.status,
    title: file.viewed === "changed" ? "確認したあとに変わりました" : file.untracked === true ? "追加 (未追跡)" : STATUS[file.status],
  }, file.viewed === "changed" ? `${file.status}•` : file.status));
}

/** The files a row's mark is for: its own, or those listed in the folder. */
export function markRow(key: string): void {
  const row = rows.rows[rows.indexOf(key)];
  if (row === undefined) return;
  const { files, snapshot } = review.shown;
  const paths = row.kind === "file" ? [row.path] : listed(files, snapshot).filter((file) => file.path.startsWith(`${row.path}/`)).map((file) => file.path);
  const done = row.kind === "file" ? row.file.viewed === "viewed" : row.viewed === row.files;
  run(review.mark(paths, !done));
}

export function toggleFolder(path: string): void {
  change(() => {
    if (!state.closed.delete(path)) state.closed.add(path);
  });
}

/** Moves the keys to a row, bringing it into sight: rows out of sight are not there to be moved to by the platform. */
function goTo(index: number): void {
  const row = rows.rows[Math.max(0, Math.min(index, rows.rows.length - 1))];
  if (row === undefined) return;
  at = row.key;
  rows.reveal(rows.indexOf(row.key), ROW);
  rows.draw();
  rows.nodeOf(row.key)?.focus({ preventScroll: true });
}

function onKey(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const key = rows.keyOf(event.target as Element);
  const index = key === null ? -1 : rows.indexOf(key);
  const row = rows.rows[index];
  if (row === undefined) return;
  switch (event.key) {
    case "ArrowDown": goTo(index + 1); break;
    case "ArrowUp": goTo(index - 1); break;
    case "Home": goTo(0); break;
    case "End": goTo(rows.rows.length - 1); break;
    case "ArrowRight":
      if (row.kind === "dir" && !row.open) toggleFolder(row.path);
      else if (row.kind === "dir") goTo(index + 1);
      break;
    case "ArrowLeft":
      if (row.kind === "dir" && row.open) toggleFolder(row.path);
      else {
        const folder = rows.rows.slice(0, index).findLastIndex((one) => one.depth < row.depth);
        if (folder >= 0) goTo(folder);
      }
      break;
    case "Enter":
      if (row.kind === "dir") toggleFolder(row.path);
      else openFile(row.path);
      break;
    case " ": markRow(row.key); break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
}
