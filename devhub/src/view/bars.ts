/** The toolbars, the menus they open, and what is said over the code. */
import { baseSaid, operationSaid } from "../page/base.js";
import { oneSided } from "../page/diff.js";
import { canSplit, matchesFound } from "./code.js";
import { filters, sendButton } from "./comments.js";
import { hintSaid } from "./cursor.js";
import { busyWords, byId, draw, drawnAs, el, icon, pathOf } from "./dom.js";
import { STATUS } from "./files.js";
import { newer } from "./go.js";
import { keysOf, titled, type Keyed } from "./keys.js";
import { review, state } from "./state.js";

const iconButton = (command: Keyed, glyph: string, attributes: Readonly<Record<string, string | boolean | undefined>> = {}, name?: string): HTMLElement =>
  el("button", { class: "dh-icon-button", "data-do": command, title: titled(command, name), "aria-label": name ?? titled(command, name), ...attributes }, icon(glyph));

const more = (menu: "more" | "files-more"): HTMLElement => {
  const name = menu === "more" ? "ファイルのその他の操作" : "一覧のその他の操作";
  return el("button", { class: "dh-icon-button", popovertarget: menu, title: name, "aria-label": name }, icon("ellipsis"));
};

const space = (): HTMLElement => el("span", { class: "space" });

/** Draws a bar from what it holds: described whole each time, and touched only when that is another. */
function bar(id: string, ...children: readonly (HTMLElement | false | undefined)[]): void {
  const held = children.filter((child) => child !== false && child !== undefined);
  draw(byId(id), held.map((child) => child.outerHTML).join(""), () => held);
}

export function drawBars(): void {
  drawFilesBar();
  drawFileBar();
  drawFoot();
  drawNews();
  drawCover();
  const words = hintSaid();
  bar("hint", words !== null && el("span", {}, words));
  byId("hint").hidden = words === null;
  drawMenus();
}

// --- the list's -------------------------------------------------------------------

const comparing = (): boolean => ["scope", "chooseBase", "reread"].some((op) => review.busy(op));

function drawFilesBar(): void {
  const { shown } = review;
  const { snapshot, files, diff } = shown;
  const base = baseSaid(diff, shown.choosing);
  const against = snapshot.scope.kind === "uncommitted" ? "未コミット" : (base?.name ?? "基準");
  bar("files-bar",
    el("button", {
      class: "dh-button base", "data-kind": "quiet", popovertarget: "base", "data-busy": comparing(),
      title: snapshot.scope.kind === "uncommitted" ? "コミットしていない変更を見ています。押すと比べる相手を選べます" : `${against} と比べています。押すと相手を選べます`,
    },
    el("span", { class: "dh-button-glyph" }, icon(snapshot.scope.kind === "uncommitted" ? "edit" : "git-branch"), el("span", { class: "dh-spinner" })),
    el("span", { class: "name" }, against), icon("chevron-down")));
  const done = files.filter((file) => file.viewed === "viewed").length;
  bar("files-tools",
    el("span", { class: "dh-caption dh-count", title: "確認済みのファイル" }, files.length === 0 ? "" : done === files.length ? "すべて確認済み" : `${String(done)} / ${String(files.length)} 確認済み`),
    space(),
    iconButton("onlyUnviewed", "eye-closed", { "aria-pressed": String(snapshot.onlyUnviewed) }, "未確認のファイルだけ"),
    iconButton("files", "search"),
    state.width !== "one" && more("files-more"));
  const operation = operationSaid(shown.operation, files.filter((file) => file.status === "U").length);
  bar("operation", operation !== null && el("p", { class: "dh-field-note" }, operation));
  byId("operation").hidden = operation === null;
}

// --- the file's ---------------------------------------------------------------------

function drawFileBar(): void {
  const { path, drawn, width } = state;
  const { snapshot } = review.shown;
  const one = width === "one";
  const file = review.file(path);
  const view = drawn?.view.path === path ? drawn.view : undefined;
  const code = view?.status ?? file?.status;
  const renamed = view?.oldPath ?? file?.oldPath;
  const unread = !state.beside && !one;
  bar("file-bar",
    one
      ? el("button", { class: "dh-icon-button", "data-do": "back", title: "ファイルの一覧へ (Esc)", "aria-label": "ファイルの一覧へ" }, icon("chevron-left"))
      : listFits()
        ? el("button", { class: "dh-icon-button", "data-do": "toggleList", "aria-pressed": String(state.listBeside), title: "ファイルの一覧を出す / しまう", "aria-label": "ファイルの一覧" }, icon("list-tree"))
        : el("button", { class: "dh-icon-button", popovertarget: "files", title: "ファイルの一覧", "aria-label": "ファイルの一覧" }, icon("list-tree")),
    path !== null && el("span", { class: "name" },
      code !== undefined && el("span", { class: "letter", "data-status": code, title: STATUS[code] }, code),
      pathOf(path),
      renamed !== undefined && !one && el("span", { class: "dh-caption from", title: `${renamed} から` }, `← ${renamed.slice(renamed.lastIndexOf("/") + 1)}`),
      file?.added !== undefined && el("span", { class: "counts dh-count" }, el("span", { class: "added" }, `+${String(file.added)}`), " ", el("span", { class: "removed" }, `−${String(file.deleted ?? 0)}`))),
    space(),
    !one && file?.viewed === "changed" && el("button", {
      class: "dh-button since", "data-kind": "quiet", "data-do": "since", "aria-pressed": String(snapshot.sinceViewed), title: titled("since"),
    }, snapshot.sinceViewed ? "確認後の変更" : "すべての変更"),
    !one && file !== undefined && viewedButton(file.viewed === "viewed"),
    !one && iconButton("previousFile", "chevron-up"),
    !one && iconButton("nextFile", "chevron-down"),
    width === "wide" && view !== undefined && view.changed && !oneSided(view) && el("button", {
      class: "dh-icon-button", "data-do": "split", disabled: !canSplit(), "aria-pressed": String(canSplit() && snapshot.layout === "split"),
      title: canSplit() ? "左右に並べる" : "左右に並べるには幅が足りません", "aria-label": "左右に並べる",
    }, icon("split-horizontal")),
    !one && more("more"),
    !one && commentsButton(),
    unread && sendButton());
}

const viewedButton = (viewed: boolean): HTMLElement =>
  iconButton("viewed", viewed ? "pass-filled" : "pass", { "aria-pressed": String(viewed) }, viewed ? "確認済み" : "確認済みにする");

/** Whether the list of files may stand beside the file: else it opens over it. */
export const listFits = (): boolean => state.pixels >= 720;

function commentsButton(): HTMLElement {
  const { comments, elements } = review.shown;
  const count = comments.length + elements.length;
  const pending = [...comments, ...elements].some((one) => one.state !== "sent");
  const column = state.width === "wide" && commentsFit();
  return el("button", {
    class: "dh-button comments", "data-kind": "quiet", ...(column ? { "data-do": "comments", "aria-pressed": String(state.beside) } : { popovertarget: "comments" }),
    title: titled("comments"), "aria-label": `コメントの一覧 (${String(count)} 件)`,
  }, icon("comment-discussion"), count > 0 && el("span", { class: "dh-badge", "data-tone": pending && "attention" }, String(count)));
}

/** Whether the comments may stand beside the code, which keeps the most of the page. */
export function commentsFit(): boolean {
  const list = state.listBeside ? state.filesWidth + 8 : 0;
  return state.pixels - list - state.commentsWidth - 8 >= 560;
}

function drawFoot(): void {
  const foot = byId("foot");
  foot.hidden = state.width !== "one";
  if (foot.hidden) return;
  const file = review.file(state.path);
  const inFile = state.level === "file";
  bar("foot",
    inFile && iconButton("previousFile", "chevron-up"),
    inFile && iconButton("nextFile", "chevron-down"),
    inFile && file !== undefined && viewedButton(file.viewed === "viewed"),
    more(inFile ? "more" : "files-more"),
    space(),
    commentsButton(),
    sendButton());
}

// --- over the code ---------------------------------------------------------------------

/** What became of the file since it was drawn, which the person may see when they like. */
function drawNews(): void {
  const news = newer();
  bar("news", news !== null && el("p", { class: "dh-message" }, news === "gone" ? "このファイルは、いまの差分からなくなりました。" : "このファイルは、見ているあいだに変わりました。"),
    news !== null && el("button", { class: "dh-button", "data-size": "small", "data-do": "see" }, "いまの内容を見る"));
  byId("news").hidden = news === null;
}

const answers = (...buttons: readonly HTMLElement[]): HTMLElement => el("div", { class: "dh-empty-actions dh-answers" }, ...buttons);

/** What stands in the place of the code: what is waited for, why there is none, or what to do. */
function drawCover(): void {
  const { shown } = review;
  const { path, drawn, reading, unreadable } = state;
  const again = el("button", { class: "dh-button", "data-do": "reread", title: titled("reread") }, busyWords("もう一度読む"));
  const uncommitted = shown.snapshot.scope.kind === "uncommitted";
  let cover: HTMLElement | null = null;
  if (shown.error !== null) cover = el("dh-failure", { heading: "差分を読めませんでした", message: shown.error }, answers(again));
  else if (shown.unread) cover = el("dh-wait", { label: "差分を読み込み中…" });
  else if (unreadable !== null) cover = el("dh-failure", { heading: "ファイルを読めませんでした", message: unreadable }, answers(again));
  else if (path === null) {
    const base = baseSaid(shown.diff, null)?.name;
    cover = el("dh-empty", {
      heading: uncommitted ? "コミットしていない変更はありません" : base === undefined ? "変更はありません" : `${base} から変わったところはありません`,
      message: uncommitted ? "ファイルが変わると、ここに出ます。" : "変更をコミットするか、ファイルが変わると、ここに出ます。",
    }, answers(uncommitted
      ? el("button", { class: "dh-button", "data-do": "scope", "data-arg": "branch" }, "ブランチの変更を見る")
      : el("button", { class: "dh-button", popovertarget: "base" }, "比べる相手を選ぶ")));
  } else if (reading !== null && drawn?.view.path !== path) cover = el("dh-wait", { label: `${path.slice(path.lastIndexOf("/") + 1)} を読み込み中…` });
  else if (drawn?.view.binary === true) {
    cover = el("dh-empty", { heading: "バイナリファイルです", message: "中身はここでは見られません。" }, answers(el("button", { class: "dh-button", "data-do": "editor", title: titled("editor") }, "エディタで開く")));
  } else if (drawn !== null && drawn.view.lines.length === 0) cover = el("dh-empty", { heading: "空のファイルです" });
  bar("cover", cover ?? false);
  byId("cover").hidden = cover === null;
  // The file before stays until the next is here, out of reach, and gives way when that takes a moment.
  const pane = byId("code");
  const waiting = cover?.localName === "dh-wait";
  pane.toggleAttribute("data-leaving", waiting);
  pane.inert = waiting;
  pane.hidden = cover !== null && !waiting;
}

/** What is searched for; after the code, which finds it. */
export function drawFind(): void {
  const box = byId("find");
  box.hidden = state.find === null;
  if (state.find === null) return;
  const count = matchesFound().length;
  const words = state.find.query === "" ? "" : count === 0 ? "一致なし" : `${String(state.find.at + 1)} / ${String(count)}`;
  const said = byId("find-count");
  if (!drawnAs(said, words)) said.textContent = words;
}

// --- the menus --------------------------------------------------------------------------

type Item = HTMLElement | false;

const item = (command: Keyed, words?: string): HTMLElement =>
  el("button", { class: "dh-row", role: "menuitem", "data-do": command }, el("span", { class: "dh-row-glyph" }), el("span", { class: "dh-row-text" }, el("span", { class: "dh-row-title" }, words ?? titleOf(command))), el("kbd", { class: "dh-keycap" }, keysOf(command)));

const titleOf = (command: Keyed): string => titled(command).replace(/ \([^()]*\)$/u, "");

const check = (command: string, on: boolean, words: string, { arg, detail, radio, disabled }: { arg?: string; detail?: string; radio?: boolean; disabled?: boolean } = {}): HTMLElement =>
  el("button", { class: "dh-row", role: radio === true ? "menuitemradio" : "menuitemcheckbox", "aria-checked": String(on), "data-do": command, "data-arg": arg, disabled, "data-lines": detail !== undefined && 2 },
    el("span", { class: "dh-row-glyph dh-menu-check" }),
    el("span", { class: "dh-row-text" }, el("span", { class: "dh-row-title" }, words), detail !== undefined && el("span", { class: "dh-row-subtitle" }, detail)));

const line = (): HTMLElement => el("hr");
const intro = (words: string): HTMLElement => el("div", { class: "dh-menu-intro" }, words);
const menu = (id: string, ...items: readonly Item[]): void => bar(id, ...items);

function drawMenus(): void {
  const { shown } = review;
  const { snapshot, diff } = shown;
  const { scope, agents, agent } = snapshot;
  const branch = scope.kind === "branch";
  const base = baseSaid(diff, shown.choosing);
  menu("base",
    intro("何と比べるか"),
    base !== null && branch && check("compareWith", true, base.name, { arg: "", radio: true, detail: [base.why, ...base.notes].filter(Boolean).join("。") }),
    !branch && check("scope", false, "このブランチの変更すべて", { arg: "branch", radio: true, detail: "分かれた元のブランチと比べます" }),
    ...(branch ? (base?.others ?? []) : []).map((one) => check("compareWith", false, one.name, { arg: one.choose, radio: true, detail: one.why })),
    check("scope", !branch, "コミットしていない変更だけ", { arg: "uncommitted", radio: true }),
    line(),
    el("button", { class: "dh-row", role: "menuitem", "data-do": "chooseRevision" }, el("span", { class: "dh-row-glyph" }), el("span", { class: "dh-row-text" }, el("span", { class: "dh-row-title" }, "ブランチ、タグ、コミットを選ぶ…"))));

  const file = review.file(state.path);
  menu("more",
    item("previousChange"),
    item("nextChange"),
    item("find"),
    item("editor"),
    line(),
    file?.viewed === "changed" && check("since", snapshot.sinceViewed, "確認したあとの変更だけ"),
    check("wrap", snapshot.wrap, "長い行を折り返す"),
    line(),
    item("help"));
  menu("files-more",
    item("files"),
    check("list", snapshot.list === "tree", "フォルダごとに並べる"),
    check("onlyUnviewed", snapshot.onlyUnviewed, "未確認のファイルだけ"),
    line(),
    item("reread"),
    item("clearMarks"),
    line(),
    item("help"));

  menu("comments-filter",
    intro("一覧に出すコメント"),
    ...filters().map(({ filter, name, count }) => check("filter", state.filter === filter, count > 0 ? `${name} ${String(count)}` : name, { arg: filter, radio: true })));

  const any = shown.comments.length + shown.elements.length > 0;
  menu("comments-more",
    intro("書いたコメントは"),
    check("mode", snapshot.mode === "review", "レビューにまとめて送る", { arg: "review", radio: true }),
    check("mode", snapshot.mode === "single", "1 件ずつすぐ送る", { arg: "single", radio: true }),
    line(),
    el("button", { class: "dh-row", role: "menuitem", "data-do": "deleteComments", disabled: !any }, el("span", { class: "dh-row-glyph" }), el("span", { class: "dh-row-text" }, el("span", { class: "dh-row-title" }, "コメントをすべて削除…"))));

  menu("agents", intro("送り先の Agent"), ...agents.map((one) => check("chooseAgent", one.id === agent?.id, one.name, { arg: one.id, radio: true })));
}

