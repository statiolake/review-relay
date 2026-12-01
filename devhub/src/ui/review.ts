/**
 * One Workspace's review page: what it shows (the scope's files, one file,
 * the comments, the composer), the person's actions on it, and what it
 * asks of the Workspace's `machine` part. Drawn by `render.ts`.
 */
import type { ActionItem, Json, Log, Page, ViewSelection } from "@devhub/api";
import { treeModel, type TreeModel } from "@devhub/api/std/pages";
import {
  MACHINE,
  type Changed,
  type Comment,
  type FilesAnswer,
  type ReviewFile,
  type ReviewState,
  type Scope,
  type ViewAnswer,
} from "../machine/protocol.js";
import {
  changeStarts,
  commentMessage,
  lineIndex,
  listOrder,
  rangeOf,
  sameScope,
  statusWord,
  submittedMessage,
  toView,
  type Range,
  type Texts,
} from "./lines.js";
import { absoluteIn, firstChangeLine, fileLine, relativeTo, type EditorAt } from "./navigate.js";
import { FILE_NODE, LIST_NODE, render } from "./render.js";

/** What the page reaches outside itself; the part's context in `index.ts`, fakes in the tests. */
export interface ReviewIo {
  /** A method of this Workspace's `machine` part (`protocol.ts`). */
  machine<T extends Json | void>(method: string, ...args: Json[]): Promise<T>;
  /** The Agent beside the Workspace, if one is. */
  beside(): Promise<{ readonly id: string; readonly name: string } | undefined>;
  send(agent: string, text: string): Promise<void>;
  ask(
    question: string,
    answers: readonly { readonly id: string; readonly label: string }[],
  ): Promise<string | undefined>;
  texts(): Texts;
  /** The Editor's current window (`ui.active()`), if it has one. */
  active(): Promise<EditorAt | undefined>;
  /** Whether the Editor holds `file` with changes not on the disk. */
  modified(file: string): Promise<boolean>;
  /** The file in the Workspace's Editor at `line`, its tab shown beside the same Agent. */
  openEditor(file: string, line: number): Promise<void>;
  readonly log: Log;
}

/** The comment being written. */
export interface Composing extends Range {
  /** The composer's id: a new one gives it the keys. */
  readonly id: string;
  readonly kind: "comment" | "question";
  readonly path: string;
  readonly value: string;
  /** Editing this pending comment's body. */
  readonly editing?: number;
}

/** What `render` draws. */
export interface Shown {
  readonly state: ReviewState;
  readonly files: FilesAnswer | undefined;
  readonly error: string | undefined;
  readonly notice: string | undefined;
  readonly list: TreeModel;
  readonly path: string | undefined;
  readonly view: ViewAnswer | undefined;
  readonly composing: Composing | undefined;
  /** The review's overall comment, while it is being submitted. */
  readonly submitting: string | undefined;
  readonly agent: { readonly id: string; readonly name: string } | undefined;
  /** Reading the scope's files, not told yet. */
  readonly loading: boolean;
  /** 指定 chosen with no revision written yet. */
  readonly pendingRevision: boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ReviewPage {
  readonly #page: Page;
  readonly #io: ReviewIo;
  readonly #root: string;
  #state: ReviewState | undefined;
  #files: FilesAnswer | undefined;
  #error: string | undefined;
  #notice: string | undefined;
  readonly #list: TreeModel;
  #path: string | undefined;
  #view: ViewAnswer | undefined;
  #viewAsked = 0;
  #composing: Composing | undefined;
  #composers = 0;
  #submitting: string | undefined;
  #agent: { readonly id: string; readonly name: string } | undefined;
  #shown = false;
  /** The Editor's place last taken or given (`file:line`): a show with the same one leaves the review where it is. */
  #editorSeen: string | undefined;
  #loading: Promise<ReviewState> | undefined;
  /** 指定 chosen with no revision written yet: the field is shown, the scope unchanged. */
  #pendingRevision = false;

  constructor(page: Page, io: ReviewIo, root: string) {
    this.#page = page;
    this.#io = io;
    this.#root = root;
    this.#list = treeModel({
      id: LIST_NODE,
      emptyMessage: "変更はありません。",
      actions: [
        { name: "viewed", label: "確認済み", key: "<Space>" },
        { name: "viewedNext", label: "確認して次へ", key: "x" },
        { name: "editor", label: "エディタで開く", key: "e" },
      ],
    });
    page.onAction((name, item) => {
      void this.queue(name, item);
    });
    page.onDidShow(() => {
      void this.show().catch((error: unknown) => this.#fail(error));
    });
    page.onDidHide(() => {
      void this.hide().catch((error: unknown) => this.#fail(error));
    });
    this.#draw();
  }

  /** The page came on screen: the state read once, the Agent beside, and following the scope. */
  async show(): Promise<void> {
    this.#shown = true;
    const state = await this.#stateRead();
    this.#agent = await this.#io.beside();
    this.#draw();
    if (!this.#shown) return;
    await this.#io.machine(MACHINE.follow, state.scope as unknown as Json);
    await this.followEditor(false);
  }

  /**
   * The review of the Editor's current file at its cursor's line
   * (the palette's "Review: Open Current File"; and a show of the page after the Editor's cursor moved,
   * which is how `Cmd+Q Cmd+R` and `:Review` from the Editor arrive: the
   * page cannot tell which surface the person came from). `force` takes
   * the place even when it is the one last taken.
   */
  async followEditor(force: boolean): Promise<void> {
    const at = await this.#io.active();
    if (at === undefined) {
      if (force) this.#say("エディタで開いているファイルがありません。");
      return;
    }
    const key = `${at.file}:${String(at.line)}`;
    if (!force && key === this.#editorSeen) return;
    this.#editorSeen = key;
    const path = relativeTo(this.#root, at.file);
    if (path === undefined) {
      this.#say(`${at.file} はこのワークスペースの外です。`);
      return;
    }
    await this.openAt(path, at.line);
    if (await this.#io.modified(at.file)) {
      this.#say("エディタで未保存の変更があります。レビューはディスクの内容です。");
    }
  }

  /** `path` in the review at its `line` (the new side's number), as a file link does. */
  async openAt(path: string, line: number): Promise<void> {
    await this.#stateRead();
    await this.#open(path, false);
    this.#page.reveal({ node: FILE_NODE, line, side: "new" });
  }

  async hide(): Promise<void> {
    this.#shown = false;
    await this.#io.machine(MACHINE.unfollow);
  }

  /** The machine part's `review.changed` for this Workspace. */
  async changed(changed: Changed): Promise<void> {
    const state = this.#state;
    if (state === undefined || !sameScope(changed.scope, state.scope)) return;
    if ("error" in changed) {
      this.#files = undefined;
      this.#error = changed.error;
      this.#draw();
      return;
    }
    await this.#takeFiles(changed.files);
  }

  async #takeFiles(files: FilesAnswer): Promise<void> {
    this.#files = files;
    this.#error = undefined;
    const paths = files.files.map((file) => file.path);
    if (this.#path === undefined || !paths.includes(this.#path)) {
      if (this.#view === undefined || this.#view.changed) {
        this.#path = this.#order()[0];
      }
    }
    this.#setList();
    this.#draw();
    await this.#readView();
  }

  async #stateRead(): Promise<ReviewState> {
    if (this.#state !== undefined) return this.#state;
    this.#loading ??= this.#io.machine<Json>(MACHINE.stateGet).then((value) => {
      const state = value as unknown as ReviewState;
      this.#state = state;
      this.#list.mode = state.list;
      return state;
    });
    try {
      return await this.#loading;
    } finally {
      this.#loading = undefined;
    }
  }

  async #save(next: ReviewState): Promise<void> {
    await this.#io.machine(MACHINE.stateSet, next as unknown as Json);
    this.#state = next;
  }

  #file(path: string | undefined): ReviewFile | undefined {
    return this.#files?.files.find((file) => file.path === path);
  }

  /** The files the list shows, in its order. */
  #order(): string[] {
    const state = this.#state;
    const files = (this.#files?.files ?? []).filter(
      (file) => state?.onlyUnviewed !== true || toView(file),
    );
    return listOrder(
      files.map((file) => file.path),
      state?.list ?? "tree",
    );
  }

  #setList(): void {
    const order = new Set(this.#order());
    this.#list.set(
      (this.#files?.files ?? [])
        .filter((file) => order.has(file.path))
        .map((file) => ({
          path: file.path,
          description: statusWord(file),
          ...(file.oldPath === undefined ? {} : { detail: `${file.oldPath} から` }),
          badge: file.viewed === "viewed" ? "✓" : file.viewed === "changed" ? "•" : "",
          tone:
            file.status === "A"
              ? ("added" as const)
              : file.status === "D"
                ? ("removed" as const)
                : ("changed" as const),
        })),
    );
    if (this.#path !== undefined && order.has(this.#path)) this.#list.focus(this.#path);
    const left = (this.#files?.files ?? []).filter(toView).length;
    this.#page.setBadge(left === 0 ? undefined : left);
  }

  async #readView(): Promise<void> {
    const state = this.#state;
    const path = this.#path;
    const asked = ++this.#viewAsked;
    if (state === undefined || path === undefined) {
      this.#view = undefined;
      this.#draw();
      return;
    }
    const full = !(state.sinceViewed && this.#file(path)?.viewed === "changed");
    let view: ViewAnswer;
    try {
      view = await this.#io.machine<Json>(
        MACHINE.view,
        state.scope as unknown as Json,
        path,
        full,
      ) as unknown as ViewAnswer;
    } catch (error: unknown) {
      if (asked !== this.#viewAsked) return;
      throw error;
    }
    if (asked !== this.#viewAsked) return;
    if (this.#view?.path === view.path && this.#view.version === view.version) return;
    this.#view = view;
    this.#draw();
  }

  async #open(path: string, focus: boolean): Promise<void> {
    if (this.#path !== path) {
      this.#path = path;
      this.#view = undefined;
      this.#composing = undefined;
    }
    if (this.#order().includes(path)) this.#list.focus(path);
    this.#draw();
    await this.#readView();
    if (focus) this.#page.reveal({ node: FILE_NODE, line: 1 });
  }

  #draw(): void {
    const state = this.#state;
    if (state === undefined) {
      this.#page.render([
        this.#error === undefined
          ? { type: "text", id: "loading", text: "レビューを読んでいます…" }
          : { type: "text", id: "error", text: this.#error, tone: "error" },
      ]);
      return;
    }
    this.#page.render(
      render({
        state,
        files: this.#files,
        error: this.#error,
        notice: this.#notice,
        list: this.#list,
        path: this.#path,
        view: this.#view,
        composing: this.#composing,
        submitting: this.#submitting,
        agent: this.#agent,
        loading: this.#files === undefined && this.#error === undefined,
        pendingRevision: this.#pendingRevision,
      }),
    );
  }

  #fail(error: unknown): void {
    this.#notice = undefined;
    this.#error = message(error);
    this.#io.log.error(this.#error);
    this.#draw();
  }

  #say(notice: string | undefined): void {
    this.#notice = notice;
    this.#draw();
  }

  // --- the person's actions --------------------------------------------------

  /**
   * The person's actions one at a time, each on the state the one before
   * left (two keys in a row must not both start from the same state). Not
   * `show` nor `changed`: `follow` waits on `review.changed`.
   */
  queue(name: string, item: ActionItem): Promise<void> {
    this.#actions = this.#actions
      .then(() => this.act(name, item))
      .catch((error: unknown) => this.#fail(error));
    return this.#actions;
  }

  #actions: Promise<void> = Promise.resolve();

  /** An action of the page (`onAction`); `render.ts` names them. */
  async act(name: string, item: ActionItem): Promise<void> {
    const state = await this.#stateRead();
    if (item.node === LIST_NODE) this.#list.apply(item);
    switch (name) {
      case "activate":
        if (item.row !== undefined) await this.#open(item.row, true);
        return;
      case "editor":
        await this.#editor(item);
        return;
      case "viewed":
        await this.#viewed(this.#target(item), false);
        return;
      case "viewedNext":
        await this.#viewed(this.#target(item), true);
        return;
      case "scope":
        await this.#scope(item);
        return;
      case "revision":
        await this.#revision(item);
        return;
      case "forget":
        await this.#forget();
        return;
      case "list":
        await this.#save({ ...state, list: state.list === "tree" ? "paths" : "tree" });
        this.#list.mode = this.#state!.list;
        this.#setList();
        this.#draw();
        return;
      case "toView":
        await this.#save({ ...state, onlyUnviewed: !state.onlyUnviewed });
        this.#setList();
        this.#draw();
        return;
      case "since":
        await this.#save({ ...state, sinceViewed: !state.sinceViewed });
        await this.#readView();
        this.#draw();
        return;
      case "mode":
        if (item.field?.value === "review" || item.field?.value === "single") {
          await this.#save({ ...state, mode: item.field.value });
          this.#draw();
        }
        return;
      case "clear":
        await this.#clear();
        return;
      case "reread":
        await this.#reread();
        return;
      case "nextFile":
      case "previousFile":
        await this.#step(name === "nextFile" ? 1 : -1);
        return;
      case "nextChange":
      case "previousChange":
        this.#change(item.view, name === "nextChange" ? 1 : -1);
        return;
      case "comment":
      case "question":
        this.#compose(name, item.view);
        return;
      case "composerChange":
        if (this.#composing !== undefined && typeof item.field?.value === "string") {
          this.#composing = { ...this.#composing, value: item.field.value };
        }
        return;
      case "composerSubmit":
        if (typeof item.field?.value === "string" && this.#composing !== undefined) {
          this.#composing = { ...this.#composing, value: item.field.value };
        }
        await this.#submitComposer(state.mode === "single");
        return;
      case "composerCancel":
        this.#composing = undefined;
        this.#draw();
        return;
      case "edit":
        this.#edit(item.row);
        return;
      case "delete":
        await this.#delete(item.row);
        return;
      case "submit":
        this.#submitting ??= "";
        this.#agent = await this.#io.beside();
        this.#draw();
        this.#page.reveal({ node: "submit", field: "summary" });
        return;
      case "summary":
        if (typeof item.field?.value === "string") this.#submitting = item.field.value;
        return;
      case "submitSend":
        await this.#submitReview();
        return;
      case "submitCancel":
        this.#submitting = undefined;
        this.#draw();
        return;
      default:
        throw new Error(`the review page has no action "${name}"`);
    }
  }

  /** Shows the page (its tab), as the person asking for it does. */
  reveal(): void {
    this.#page.reveal();
  }

  /** `e`: a file row's first change, else the cursor's line of the file shown, in the Editor. */
  async #editor(item: ActionItem): Promise<void> {
    const state = this.#state!;
    let path: string;
    let line: number;
    if (item.node === LIST_NODE) {
      if (item.row === undefined || item.row.endsWith("/")) {
        this.#say("ファイルを選んでください。");
        return;
      }
      path = item.row;
      const view = (await this.#io.machine<Json>(
        MACHINE.view,
        state.scope as unknown as Json,
        path,
        true,
      )) as unknown as ViewAnswer;
      line = view.changed ? firstChangeLine(view.lines) : 1;
    } else {
      const shown = this.#view;
      if (shown === undefined || item.view === undefined || shown.binary === true) return;
      path = shown.path;
      line = fileLine(shown.lines, item.view.cursor, !shown.changed);
    }
    const file = absoluteIn(this.#root, path);
    this.#editorSeen = `${file}:${String(line)}`;
    await this.#io.openEditor(file, line);
  }

  /** The row an action is on, else the file shown. */
  #target(item: ActionItem): string | undefined {
    return item.node === LIST_NODE ? item.row : this.#path;
  }

  async #viewed(target: string | undefined, next: boolean): Promise<void> {
    const state = this.#state!;
    if (target === undefined) return;
    const files = this.#files?.files ?? [];
    const folder = target.endsWith("/");
    const chosen = folder
      ? files.filter((file) => file.path.startsWith(target))
      : files.filter((file) => file.path === target);
    if (chosen.length === 0) {
      this.#say("このファイルは差分にありません。");
      return;
    }
    // A folder is marked when any of its files is still to view, else cleared.
    const mark = next || chosen.some(toView);
    await this.#io.machine(
      MACHINE.mark,
      state.scope as unknown as Json,
      chosen.map((file) => ({ path: file.path, hash: mark ? file.hash : "" })),
    );
    if (!next) return;
    const order = this.#order();
    const from = order.indexOf(target);
    const after = [...order.slice(from + 1), ...order.slice(0, Math.max(from, 0))];
    const following = after.find((path) => {
      const file = this.#file(path);
      return file !== undefined && toView(file);
    });
    if (following === undefined) {
      this.#say("確認するファイルはもうありません。");
      return;
    }
    await this.#open(following, false);
  }

  async #step(by: 1 | -1): Promise<void> {
    const order = this.#order();
    if (order.length === 0) return;
    const at = this.#path === undefined ? -1 : order.indexOf(this.#path);
    const next = order[(at + by + order.length) % order.length]!;
    await this.#open(next, false);
  }

  #change(view: ViewSelection | undefined, by: 1 | -1): void {
    const shown = this.#view;
    if (shown === undefined || !shown.changed || view === undefined) return;
    const at = lineIndex(shown.lines, view.cursor, false);
    const starts = changeStarts(shown.lines);
    const to = by === 1 ? starts.find((s) => s > at) : starts.filter((s) => s < at).at(-1);
    if (to === undefined) {
      this.#say(by === 1 ? "この先に変更はありません。" : "この前に変更はありません。");
      return;
    }
    const line = shown.lines[to]!;
    this.#page.reveal(
      line.n !== undefined
        ? { node: FILE_NODE, line: line.n, side: "new" }
        : { node: FILE_NODE, line: line.o!, side: "old" },
    );
  }

  #compose(kind: "comment" | "question", view: ViewSelection | undefined): void {
    const shown = this.#view;
    if (shown === undefined || view === undefined || shown.binary === true) return;
    const code = !shown.changed;
    const from = lineIndex(shown.lines, view.range?.start ?? view.cursor, code);
    const to = lineIndex(shown.lines, view.range?.end ?? view.cursor, code);
    this.#composing = {
      ...rangeOf(shown.lines, from, to),
      id: `composer-${String(++this.#composers)}`,
      kind,
      path: shown.path,
      value: "",
    };
    this.#notice = undefined;
    this.#draw();
  }

  #edit(row: string | undefined): void {
    const comment = this.#comment(row);
    if (comment.state !== "pending") throw new Error("a sent comment cannot be edited");
    this.#composing = {
      id: `composer-${String(++this.#composers)}`,
      kind: comment.kind,
      path: comment.path,
      side: comment.side,
      start: comment.start,
      end: comment.end,
      quote: comment.quote,
      value: comment.body,
      editing: comment.id,
    };
    this.#draw();
  }

  #comment(row: string | undefined): Comment {
    const id = Number(row?.replace(/^comment-/u, ""));
    const comment = this.#state!.comments.find((one) => one.id === id);
    if (comment === undefined) throw new Error(`no comment ${String(row)}`);
    return comment;
  }

  async #delete(row: string | undefined): Promise<void> {
    const comment = this.#comment(row);
    const state = this.#state!;
    await this.#save({
      ...state,
      comments: state.comments.filter((one) => one.id !== comment.id),
    });
    this.#draw();
  }

  /** The composer's submit: a question or a single comment sent now, a review's kept pending. */
  async #submitComposer(single: boolean): Promise<void> {
    const composing = this.#composing;
    const state = this.#state!;
    if (composing === undefined) return;
    if (composing.value.trim() === "") {
      this.#say("何も書かれていません。");
      return;
    }
    if (composing.editing !== undefined) {
      await this.#save({
        ...state,
        comments: state.comments.map((one) =>
          one.id === composing.editing ? { ...one, body: composing.value } : one,
        ),
      });
      this.#composing = undefined;
      this.#draw();
      return;
    }
    const now = composing.kind === "question" || single;
    const comment: Comment = {
      id: state.nextId,
      path: composing.path,
      side: composing.side,
      start: composing.start,
      end: composing.end,
      quote: composing.quote,
      body: composing.value,
      kind: composing.kind,
      state: "pending",
    };
    let sent: Comment = comment;
    if (now) {
      const agent = await this.#recipient();
      if (agent === undefined) return;
      await this.#io.send(agent.id, commentMessage(this.#io.texts(), this.#root, comment));
      sent = { ...comment, state: "sent", sentAt: Date.now() };
    }
    await this.#save({
      ...state,
      nextId: state.nextId + 1,
      comments: [...state.comments, sent],
    });
    this.#composing = undefined;
    this.#notice = now ? `${this.#agent!.name} に送りました。` : undefined;
    this.#draw();
  }

  /** The Agent beside the area now; with none, said and `undefined`. */
  async #recipient(): Promise<{ readonly id: string; readonly name: string } | undefined> {
    this.#agent = await this.#io.beside();
    if (this.#agent === undefined) this.#say("送り先の Agent がいません");
    return this.#agent;
  }

  async #submitReview(): Promise<void> {
    const state = this.#state!;
    const summary = this.#submitting ?? "";
    const pending = state.comments.filter((one) => one.state === "pending");
    if (pending.length === 0 && summary.trim() === "") {
      this.#say("送るコメントがありません。");
      return;
    }
    const agent = await this.#recipient();
    if (agent === undefined) return;
    await this.#io.send(
      agent.id,
      submittedMessage(this.#io.texts(), this.#root, summary, pending),
    );
    const at = Date.now();
    await this.#save({
      ...state,
      comments: state.comments.map((one) =>
        one.state === "pending" ? { ...one, state: "sent", sentAt: at } : one,
      ),
    });
    this.#submitting = undefined;
    this.#notice = `${agent.name} にレビューを送りました。`;
    this.#draw();
  }

  async #clear(): Promise<void> {
    const state = this.#state!;
    const answer = await this.#io.ask("この差分の確認済みの印をすべて消しますか。", [
      { id: "clear", label: "消去" },
      { id: "keep", label: "やめる" },
    ]);
    if (answer !== "clear") return;
    await this.#io.machine(MACHINE.clearMarks, state.scope as unknown as Json);
  }

  async #reread(): Promise<void> {
    const state = this.#state!;
    try {
      const files = await this.#io.machine<Json>(MACHINE.files, state.scope as unknown as Json);
      await this.#takeFiles(files as unknown as FilesAnswer);
    } catch (error: unknown) {
      this.#files = undefined;
      this.#error = message(error);
      this.#draw();
    }
  }

  async #setScope(scope: Scope, recent: readonly string[]): Promise<void> {
    const state = this.#state!;
    await this.#save({ ...state, scope, recent });
    this.#files = undefined;
    this.#error = undefined;
    this.#view = undefined;
    this.#path = undefined;
    this.#composing = undefined;
    this.#setList();
    this.#draw();
    if (this.#shown) await this.#io.machine(MACHINE.follow, scope as unknown as Json);
    else await this.#reread();
  }

  async #scope(item: ActionItem): Promise<void> {
    const state = this.#state!;
    const value = item.field?.value;
    if (value === "branch" || value === "uncommitted") {
      this.#pendingRevision = false;
      await this.#setScope({ kind: value }, state.recent);
    } else if (value === "revision") {
      const revision = state.scope.kind === "revision" ? state.scope.revision : state.recent[0];
      if (revision === undefined) {
        this.#pendingRevision = true;
        this.#draw();
        this.#page.reveal({ node: "revision", field: "revision" });
        return;
      }
      await this.#setScope({ kind: "revision", revision }, state.recent);
    }
  }

  async #revision(item: ActionItem): Promise<void> {
    const state = this.#state!;
    const value = item.field?.value;
    if (typeof value !== "string") return;
    const revision = value.trim();
    if (revision === "") return;
    if (state.scope.kind === "revision" && state.scope.revision === revision) return;
    this.#pendingRevision = false;
    await this.#setScope(
      { kind: "revision", revision },
      [revision, ...state.recent.filter((one) => one !== revision)].slice(0, 10),
    );
  }

  /** 履歴から消す: the revision shown leaves the recent ones. */
  async #forget(): Promise<void> {
    const state = this.#state!;
    if (state.scope.kind !== "revision") return;
    const revision = state.scope.revision;
    await this.#save({ ...state, recent: state.recent.filter((one) => one !== revision) });
    this.#draw();
  }
}
