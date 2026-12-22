/** What each command does: a press (`data-do`), a menu's row and a key all come here. */
import type { Json } from "@devhub/api";
import { ordered } from "../page/tree.js";
import { listFits, commentsFit } from "./bars.js";
import { chooseFile, chooseRevision, compareWith } from "./chooser.js";
import { matchesFound, rows } from "./code.js";
import {
  commentHere,
  goToComment,
  hint,
  lineAt,
  move,
  moveHalf,
  moveToChange,
  moveToComment,
  moveToEnd,
  moveToMatch,
  showMatch,
} from "./cursor.js";
import { closeDialog, confirm, openHelp, openSend, send } from "./dialogs.js";
import { byId } from "./dom.js";
import { markRow, toggleFolder } from "./files.js";
import { keepLeft, newer, openFile, refresh } from "./go.js";
import type { Keyed } from "./keys.js";
import { ask } from "./part.js";
import { change, keepPlace, review, run, state } from "./state.js";
import * as writing from "./writing.js";

/** `arg`: what the pressed thing is of. `count`: how many times, by a number typed before the key. */
type Does = (arg: string, count: number) => unknown;

const files = () => ordered(review.shown.files, review.shown.snapshot);

/** The `by`th listed file from the one shown, which need not be listed itself. */
function step(by: number): void {
  const listed = new Set(files().map((file) => file.path));
  const all = ordered(review.shown.files, { ...review.shown.snapshot, onlyUnviewed: false });
  const at = all.findIndex((file) => file.path === state.path);
  const on = (by > 0 ? all.slice(at + 1) : all.slice(0, Math.max(at, 0)).reverse()).filter((file) => listed.has(file.path));
  const file = on[Math.min(Math.abs(by), on.length) - 1];
  if (file === undefined) hint(by > 0 ? "最後のファイルです" : "最初のファイルです");
  else openFile(file.path);
}

/** Whether the file may be marked: what is on screen is what the mark is of. */
function markable(): boolean {
  if (review.file(state.path) === undefined) return false;
  if (newer() === null) return true;
  hint("このファイルは見ているあいだに変わりました。いまの内容を見てから確認済みにしてください");
  return false;
}

function viewedNext(): void {
  const path = state.path;
  if (path === null || !markable()) return;
  const all = files();
  const at = all.findIndex((file) => file.path === path);
  const next = [...all.slice(at + 1), ...all.slice(0, Math.max(at, 0))].find((file) => file.path !== path && file.viewed !== "viewed");
  change(() => {
    run(review.mark([path], true));
    if (next === undefined) hint("すべてのファイルが確認済みです");
    else openFile(next.path);
  });
}

function unfold(key: string | null): void {
  const at = key === null ? -1 : rows.indexOf(key);
  const row = rows.rows[at];
  if (row?.kind !== "fold") return;
  change(() => {
    for (const line of row.hides) state.shown.add(line);
    if (state.cursor === key) state.cursor = row.hides[0]!;
  });
}

async function openComment(open: boolean): Promise<void> {
  const row = rows.rows[state.cursor === null ? -1 : rows.indexOf(state.cursor)];
  if (open && row?.kind === "fold") return unfold(row.key);
  const id = await commentHere(open ? "表示する" : "隠す");
  if (id === null) return;
  const sent = review.shown.comments.find((one) => one.id === id)?.state === "sent";
  change(() => {
    // A sent one goes from hidden to its line to the whole of it, and back.
    if (open) {
      if (!state.hidden.delete(id) && sent) state.opened.add(id);
    } else if (!state.opened.delete(id)) state.hidden.add(id);
  });
}

async function deleteComment(id: number): Promise<void> {
  const one = [...review.shown.comments, ...review.shown.elements].find((comment) => comment.id === id);
  if (one === undefined) return;
  const words = one.body.trim().split("\n")[0]!;
  if (await confirm("このコメントを削除しますか", `「${words}」を消します。元には戻せません。`, "削除")) await review.remove(id);
}

function openEditor(): void {
  const { path, drawn } = state;
  if (path === null) return;
  const at = lineAt();
  // A deleted line has none now: the nearest after it that is there.
  const from = drawn === null || at === null ? 0 : drawn.view.lines.findIndex((one) => (at.side === "new" ? one.n : one.o) === at.start);
  const line = drawn?.view.lines.slice(Math.max(0, from)).find((one) => one.n !== undefined)?.n ?? 1;
  run(ask("editor", { path, line }));
}

function escape(): void {
  if (state.selection !== null || state.visual !== null) {
    change(() => {
      state.selection = null;
      state.visual = null;
    });
  } else if (state.find !== null) DOES.closeFind!("", 1);
  else if (state.width === "one" && state.level === "file") DOES.back!("", 1);
}

export function openFind(): void {
  change(() => {
    state.find ??= { query: "", at: 0 };
  });
  const field = byId<HTMLInputElement>("find-field");
  field.value = state.find!.query;
  field.focus();
  field.select();
}

/** Searches as it is typed, from the cursor's line on. */
export function find(query: string): void {
  change(() => {
    state.find = { query, at: 0 };
  });
  const from = state.cursor === null ? 0 : rows.indexOf(state.cursor);
  const at = matchesFound().findIndex((one) => rows.indexOf(one.key) >= from);
  if (at > 0) {
    change(() => {
      state.find = { query, at };
    });
  }
  const match = matchesFound()[state.find!.at];
  if (match !== undefined) {
    const cursor = state.cursor;
    showMatch();
    // The cursor waits for the search to be accepted.
    change(() => {
      state.cursor = cursor;
    });
  }
}

/** Opens what a button of the page opens, from that button, or puts it away. */
function popover(id: string): void {
  const source = [...document.querySelectorAll<HTMLElement>(`[popovertarget="${id}"]`)].find((one) => one.checkVisibility());
  byId(id).togglePopover({ ...(source && { source }) } as never);
}

const DOES: Readonly<Partial<Record<string, Does>>> & Readonly<Record<Keyed, Does>> = {
  down: (_, count) => move(count),
  up: (_, count) => move(-count),
  first: () => moveToEnd(-1),
  last: () => moveToEnd(1),
  halfDown: () => moveHalf(1),
  halfUp: () => moveHalf(-1),
  nextFile: (_, count) => step(count),
  previousFile: (_, count) => step(-count),
  nextChange: (_, count) => moveToChange(count),
  previousChange: (_, count) => moveToChange(-count),
  unfold: (key) => unfold(key || state.cursor),
  find: openFind,
  closeFind: () => {
    change(() => {
      state.find = null;
    });
    byId("code").focus({ preventScroll: true });
  },
  acceptFind: () => {
    if (matchesFound().length > 0) showMatch();
    byId("code").focus({ preventScroll: true });
  },
  nextMatch: (_, count) => moveToMatch(count),
  previousMatch: (_, count) => moveToMatch(-count),
  files: chooseFile,
  editor: openEditor,

  comment: () => writing.writeHere("comment"),
  question: () => writing.writeHere("question"),
  select: () => {
    const line = lineAt();
    if (line === null) return;
    change(() => {
      state.selection = state.visual === null ? line : null;
      state.visual = state.visual === null ? line.start : null;
    });
  },
  nextComment: () => moveToComment(1),
  previousComment: () => moveToComment(-1),
  edit: async () => {
    const id = await commentHere("編集する");
    if (id === null) return;
    if (review.shown.comments.find((one) => one.id === id)?.state !== "pending") hint("送信済みのコメントは編集できません");
    else writing.write({ kind: "edit", id });
  },
  delete: async () => {
    const id = await commentHere("削除する");
    if (id !== null) await deleteComment(id);
  },
  open: () => openComment(true),
  close: () => openComment(false),
  openAll: () => change(() => state.hidden.clear()),
  closeAll: () =>
    change(() => {
      for (const one of review.shown.comments) state.hidden.add(one.id);
      state.opened.clear();
    }),
  comments: () => {
    if (state.width !== "wide" || !commentsFit()) {
      popover("comments");
      return;
    }
    change(() => {
      state.column = !state.column;
    });
    keepPlace();
  },
  submit: openSend,

  viewed: () => {
    if (state.path !== null && markable()) return review.mark([state.path], review.file(state.path)?.viewed !== "viewed");
  },
  viewedNext,
  since: async () => {
    if (review.file(state.path)?.viewed !== "changed") {
      hint("確認したあとの変更はありません");
      return;
    }
    const set = review.set("sinceViewed", !review.shown.snapshot.sinceViewed);
    refresh();
    await set;
  },
  onlyUnviewed: () => review.set("onlyUnviewed", !review.shown.snapshot.onlyUnviewed),
  list: () => review.set("list", review.shown.snapshot.list === "tree" ? "paths" : "tree"),
  reread: async () => {
    const again = review.reread();
    if (state.unreadable !== null) refresh();
    await again;
    refresh();
  },
  clearMarks: async () => {
    if (await confirm("確認済みの印をすべて消しますか", "この差分のファイルが、すべて未確認に戻ります。", "消す")) await review.clearMarks();
  },
  help: openHelp,

  // What has no key of its own.
  escape,
  back: () => {
    keepLeft();
    change(() => {
      state.level = "files";
    });
    keepPlace();
  },
  toggleList: () => {
    if (!listFits()) {
      popover("files");
      return;
    }
    change(() => {
      state.list = !state.list;
    });
    keepPlace();
  },
  openFile: (path) => {
    if (byId("files").matches(":popover-open")) byId("files").hidePopover();
    openFile(path);
  },
  toggleFolder,
  mark: markRow,
  see: () => refresh(),
  split: () => review.set("layout", review.shown.snapshot.layout === "split" ? "inline" : "split"),
  wrap: () => review.set("wrap", !review.shown.snapshot.wrap),
  scope: async (kind) => {
    await review.scope({ kind: kind === "uncommitted" ? "uncommitted" : "branch" });
    refresh(true);
  },
  compareWith,
  chooseRevision,
  chooseAgent: (id) => review.chooseAgent(id),
  openAgent: (id) => ask("openAgent", { id } as Record<string, Json>),
  mode: (mode) => review.set("mode", mode),
  filter: (filter) => {
    change(() => {
      state.filter = filter as typeof state.filter;
    });
    keepPlace();
  },
  goToComment: (arg) => {
    const id = Number(arg);
    if (review.shown.elements.some((one) => one.id === id)) {
      if (review.shown.elements.find((one) => one.id === id)?.state === "pending") writing.write({ kind: "edit", id });
      return;
    }
    if (byId("comments").matches(":popover-open")) byId("comments").hidePopover();
    goToComment(id, true);
  },
  toggleComment: (arg) =>
    change(() => {
      if (!state.opened.delete(Number(arg))) state.opened.add(Number(arg));
    }),
  reply: (id) => writing.reply(Number(id)),
  editComment: (id) => writing.editComment(Number(id)),
  deleteComment: (id) => deleteComment(Number(id)),
  deleteComments: async () => {
    if (await confirm("コメントをすべて削除しますか", "保留中のものも、送信済みの控えも消えます。元には戻せません。", "すべて削除")) await review.removeAll();
  },
  resume: (key) => writing.resume(key),
  dropDraft: writing.dropDraft,
  undrop: writing.undrop,
  dropWriting: writing.dropWriting,
  submitWriting: writing.submitWriting,
  pickElement: async () => {
    if ((await review.pickElement()) === null) hint("要素は選ばれませんでした");
  },
  send,
  closeDialog,
};

/** Runs a command; what the last one had to say goes. A refusal is said, in every case. */
export function perform(command: string, arg = "", count = 1): void {
  const does = DOES[command];
  if (does === undefined) throw new Error(`the page has no command "${command}"`);
  if (state.hint !== null) {
    change(() => {
      state.hint = null;
    });
  }
  // Each draws what it changed before it goes on (a field is there to be written in).
  run((async () => void (await does(arg, count)))());
}
