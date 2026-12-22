/**
 * One Workspace's review page: a web frame drawing the standalone viewer's
 * page (`devhub/page/`), and this, what the frame asks of the Workspace's
 * `machine` part, of the Agent beside it and of the Editor (`frame.ts`).
 * The frame holds what is on screen (the file shown, the cursor, folds);
 * this holds the review: the state in `workspace.storage`, the scope's
 * files, the overall comment being written, and sending.
 */
import type { FrameHandle, Json, Log, Page, Theme } from "@devhub/api";
import {
  MACHINE,
  STATE_CHANGED,
  type Changed,
  type Comment,
  type ElementComment,
  type FilesAnswer,
  parseElement,
  type PickedElement,
  type ReviewState,
  type Scope,
  type ViewAnswer,
} from "../machine/protocol.js";
import {
  agentLink,
  FRAME_ID,
  parseRequest,
  type FrameEvent,
  type Hello,
  type Layout,
  type Snapshot,
} from "./frame.js";
import {
  commentMessage,
  elementMessage,
  rangeOf,
  sameScope,
  submittedMessage,
  toView,
  type Texts,
} from "./lines.js";
import { absoluteIn, relativeTo, type EditorAt } from "./navigate.js";

/** What the page reaches outside itself; the part's context in `index.ts`, fakes in the tests. */
export interface ReviewIo {
  /** A method of this Workspace's `machine` part (`protocol.ts`). */
  machine<T extends Json | void>(method: string, ...args: Json[]): Promise<T>;
  /** The Agent beside the Workspace (`agents.beside`), if one is: what a send goes to unless the person chose another. */
  beside(): Promise<AgentRef | undefined>;
  /** Every Agent of the Workspace (`agents.list`), in the Sidebar's order. */
  agents(): Promise<readonly AgentRef[]>;
  /** The Agent the person chose to send to, as kept in the Workspace's storage; `undefined` when they chose none. */
  chosenAgent(): Promise<string | undefined>;
  /** Keeps the person's choice of the Agent to send to. */
  chooseAgent(id: string): Promise<void>;
  send(agent: string, text: string): Promise<void>;
  texts(): Texts;
  /** The theme and the Editor's font (`ui.theme()`). */
  theme(): Promise<Theme>;
  /** The layout the person chose last, DevHub-wide. */
  layout(): Promise<Layout>;
  setLayout(layout: Layout): Promise<void>;
  /** The Editor's current window (`ui.active()`), if it has one. */
  active(): Promise<EditorAt | undefined>;
  /** Whether the Editor holds `file` with changes not on the disk. */
  modified(file: string): Promise<boolean>;
  /** The file in the Workspace's Editor at `line`, its tab shown beside the same Agent. */
  openEditor(file: string, line: number): Promise<void>;
  /**
   * Follows a `devhub:` link as DevHub's own chips do (`links.open`);
   * `undefined` on a DevHub that has no such call, where the Agent is drawn
   * as a pill that is not a link.
   */
  readonly openLink: ((url: string) => Promise<void>) | undefined;
  /**
   * The person picks an element of the page in front of the Workspace's
   * browser in DevHub (`browser.pickElement`); `undefined` when they picked
   * none.
   */
  pickElement(): Promise<PickedElement | undefined>;
  /** Shows the review's page in its Workspace again (`pages.show`), as after a pick in DevHub's browser. */
  showPage(): Promise<void>;
  readonly log: Log;
}

/** An Agent as DevHub names it to an extension. */
export interface AgentRef {
  readonly id: string;
  readonly name: string;
}

/** Said when the Workspace has no Agent to send to. */
export const NO_AGENT = "このワークスペースに Agent がいません。Agent を起動してください。";
/** Said when the Workspace has Agents but none is chosen or beside the page. */
export const CHOOSE_AGENT = "送り先の Agent を選んでください。";
/** Said when the review changed elsewhere after this page read it: nothing was written over it. */
export const CHANGED_ELSEWHERE =
  "このワークスペースのレビューが、この画面で読んだあとに別の場所で変わりました。読み直したので、もう一度操作してください。";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function text(value: Json | undefined, what: string): string {
  if (typeof value !== "string") throw new Error(`${what} must be a string`);
  return value;
}

function whole(value: Json | undefined, what: string, least: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < least)
    throw new Error(`${what} must be an integer of at least ${String(least)}`);
  return value;
}

export class ReviewPage {
  readonly #page: Page;
  readonly #frame: FrameHandle;
  readonly #io: ReviewIo;
  readonly #root: string;
  #state: ReviewState | undefined;
  #loading: Promise<ReviewState> | undefined;
  #files: FilesAnswer | undefined;
  #error: string | undefined;
  #summary = "";
  /**
   * The element the person picked whose comment is not written yet. The
   * part keeps it, not the frame: DevHub shows its browser for the pick,
   * and the frame, which may be drawn anew when its page is shown again,
   * opens the composer from the snapshot.
   */
  #picked: PickedElement | undefined;
  #layout: Layout | undefined;
  /** The Agent a send goes to: the person's choice while it is in `#agents`, else the one beside. */
  #agent: AgentRef | undefined;
  /** The Workspace's Agents, as last asked. */
  #agents: readonly AgentRef[] = [];
  #shown = false;
  /** The Editor's place last taken or given (`file:line`): a show with the same one leaves the review where it is. */
  #editorSeen: string | undefined;
  /** The frame's requests that change the review, one at a time, each on the state the last one left. */
  #actions: Promise<void> = Promise.resolve();

  constructor(page: Page, io: ReviewIo, root: string) {
    this.#page = page;
    this.#io = io;
    this.#root = root;
    page.render([{ type: "frame", id: FRAME_ID, source: { page: "index.html" } }]);
    this.#frame = page.frame(FRAME_ID);
    this.#frame.onMessage((value) => {
      this.#receive(value);
    });
    page.onDidShow(() => {
      void this.show().catch((error: unknown) => this.#fail(error));
    });
    page.onDidHide(() => {
      void this.hide().catch((error: unknown) => this.#fail(error));
    });
  }

  /** The page came on screen: the state read once, the Agent beside, and following the scope. */
  async show(): Promise<void> {
    this.#shown = true;
    const state = await this.#stateRead();
    await this.#agentsRead();
    this.#snapshot();
    if (!this.#shown) return;
    await this.#io.machine(MACHINE.follow, state.scope as unknown as Json);
    await this.followEditor(false);
  }

  async hide(): Promise<void> {
    this.#shown = false;
    await this.#io.machine(MACHINE.unfollow);
  }

  /** Shows the page (its pane), as the person asking for it does. */
  reveal(): void {
    this.#page.reveal();
  }

  /** The theme or the Editor's font changed. */
  async themeChanged(): Promise<void> {
    this.#post({ type: "theme", theme: await this.#io.theme() });
  }

  /**
   * The review of the Editor's current file at its cursor's line (the
   * palette's "Review: Open Current File", and a show of the page after the
   * Editor's cursor moved). `force` takes the place even when it is the one
   * last taken.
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
    this.openAt(path, at.line);
    if (await this.#io.modified(at.file)) {
      this.#say("エディタで未保存の変更があります。レビューはディスクの内容です。");
    }
  }

  /** `path` in the review at its `line` (the new side's number), as a file link does. */
  openAt(path: string, line: number): void {
    this.#post({ type: "open", path, line });
  }

  /** The machine part's `review.changed` for this Workspace. */
  changed(changed: Changed): void {
    const state = this.#state;
    if (state === undefined || !sameScope(changed.scope, state.scope)) return;
    if ("error" in changed) {
      this.#files = undefined;
      this.#error = changed.error;
    } else {
      this.#files = changed.files;
      this.#error = undefined;
    }
    this.#tellFiles();
  }

  // --- the frame ---------------------------------------------------------------

  #post(event: FrameEvent): void {
    this.#frame.post(event as unknown as Json);
  }

  #receive(value: Json): void {
    let request;
    try {
      request = parseRequest(value);
    } catch (error: unknown) {
      this.#io.log.error(message(error));
      return;
    }
    const answer = (result: Promise<Json>): void => {
      void result.then(
        (value) => this.#frame.post({ type: "response", id: request.id, value }),
        (error: unknown) => {
          this.#io.log.error(`${request.op}: ${message(error)}`);
          this.#frame.post({ type: "response", id: request.id, error: message(error) });
        },
      );
    };
    // Reads go at once, and a pick, which waits on the person; changes
    // wait for the one before.
    if (request.op === "hello" || request.op === "view" || request.op === "pickElement") {
      answer(this.handle(request.op, request.args));
      return;
    }
    const done = this.#actions.then(() => this.handle(request.op, request.args));
    this.#actions = done.then(
      () => undefined,
      () => undefined,
    );
    answer(done);
  }

  /** A request of the frame's; its answer, or a rejection with the sentence it shows. */
  async handle(op: string, args: Readonly<Record<string, Json>>): Promise<Json> {
    // Every request works on the review as read: one that could not be read
    // is refused here, and nothing is written over it.
    const state = await this.#stateRead();
    switch (op) {
      case "hello":
        return (await this.#hello()) as unknown as Json;
      case "view":
        return (await this.#view(text(args.path, "path"), args.full === true)) as unknown as Json;
      case "mark":
        await this.#io.machine(MACHINE.mark, state.scope as unknown as Json, args.files ?? null);
        return null;
      case "clearMarks":
        await this.#io.machine(MACHINE.clearMarks, state.scope as unknown as Json);
        return null;
      case "reread":
        await this.#reread();
        return null;
      case "set":
        await this.#set(text(args.name, "name"), args.value);
        return null;
      case "scope":
        await this.#setScope(this.#scopeOf(args), state.recent);
        return null;
      case "revision":
        await this.#revision(text(args.revision, "revision"));
        return null;
      case "forget": {
        const revision = text(args.revision, "revision");
        await this.#save({ ...state, recent: state.recent.filter((one) => one !== revision) });
        this.#snapshot();
        return null;
      }
      case "comment":
        return await this.#comment(args);
      case "edit": {
        const id = whole(args.id, "id", 1);
        const body = text(args.body, "body");
        if (this.#commentById(id).state !== "pending") throw new Error("送信済みのコメントは編集できません。");
        await this.#save({
          ...state,
          comments: state.comments.map((one) => (one.id === id ? { ...one, body } : one)),
          elements: state.elements.map((one) => (one.id === id ? { ...one, body } : one)),
        });
        this.#snapshot();
        return null;
      }
      case "delete": {
        const id = whole(args.id, "id", 1);
        this.#commentById(id);
        await this.#save({
          ...state,
          comments: state.comments.filter((one) => one.id !== id),
          elements: state.elements.filter((one) => one.id !== id),
        });
        this.#snapshot();
        return null;
      }
      case "deleteComments":
        await this.#save({ ...state, comments: [], elements: [] });
        this.#snapshot();
        return null;
      case "pickElement":
        return await this.#pickElement();
      case "elementComment":
        return await this.#elementComment(args);
      case "dropPicked":
        this.#picked = undefined;
        this.#snapshot();
        return null;
      case "summary":
        this.#summary = text(args.text, "text");
        return null;
      case "submit":
        return await this.#submit();
      case "editor": {
        const file = absoluteIn(this.#root, text(args.path, "path"));
        const line = whole(args.line, "line", 1);
        this.#editorSeen = `${file}:${String(line)}`;
        await this.#io.openEditor(file, line);
        return null;
      }
      case "agents":
        await this.#agentsRead();
        this.#snapshot();
        return null;
      case "chooseAgent": {
        const id = text(args.id, "id");
        await this.#agentsRead();
        const agent = this.#agents.find((one) => one.id === id);
        if (agent === undefined) {
          this.#snapshot();
          throw new Error("その Agent はもうこのワークスペースにいません。");
        }
        await this.#io.chooseAgent(id);
        this.#agent = agent;
        this.#snapshot();
        return null;
      }
      case "openAgent": {
        const id = text(args.id, "id");
        if (id === "") throw new Error("id must not be empty");
        if (this.#io.openLink === undefined) throw new Error("この DevHub は Agent へのリンクを開けません。");
        await this.#io.openLink(agentLink(id));
        return null;
      }
      default:
        throw new Error(`the review page has no request "${op}"`);
    }
  }

  async #hello(): Promise<Hello> {
    const snapshot = await this.#snapshotOf();
    return {
      snapshot,
      files: this.#files ?? null,
      error: this.#error ?? null,
      theme: await this.#io.theme(),
    };
  }

  async #snapshotOf(): Promise<Snapshot> {
    const state = await this.#stateRead();
    this.#layout ??= await this.#io.layout();
    return {
      root: this.#root,
      scope: state.scope,
      recent: state.recent,
      list: state.list,
      sinceViewed: state.sinceViewed,
      onlyUnviewed: state.onlyUnviewed,
      mode: state.mode,
      comments: state.comments,
      elements: state.elements,
      picked: this.#picked ?? null,
      summary: this.#summary,
      layout: this.#layout,
      agents: this.#agents,
      agent:
        this.#agent === undefined
          ? null
          : {
              id: this.#agent.id,
              name: this.#agent.name,
              link: this.#io.openLink === undefined ? null : agentLink(this.#agent.id),
            },
    };
  }

  /** Tells the frame the review as it is now. */
  #snapshot(): void {
    void this.#snapshotOf().then(
      (snapshot) => this.#post({ type: "snapshot", snapshot }),
      (error: unknown) => this.#fail(error),
    );
  }

  #tellFiles(): void {
    const left = (this.#files?.files ?? []).filter(toView).length;
    this.#page.setBadge(left === 0 ? undefined : left);
    this.#post({ type: "files", files: this.#files ?? null, error: this.#error ?? null });
  }

  #fail(error: unknown): void {
    this.#io.log.error(message(error));
    this.#say(message(error));
  }

  #say(notice: string): void {
    this.#post({ type: "notice", text: notice });
  }

  // --- the review ----------------------------------------------------------------

  async #stateRead(): Promise<ReviewState> {
    if (this.#state !== undefined) return this.#state;
    this.#loading ??= this.#io.machine<Json>(MACHINE.stateGet).then((value) => {
      const state = value as unknown as ReviewState;
      this.#state = state;
      return state;
    });
    try {
      return await this.#loading;
    } finally {
      this.#loading = undefined;
    }
  }

  /**
   * Writes `next` over the state this page read, and only over it: the
   * machine part refuses when what is kept is no longer that (changed
   * elsewhere), and the page then reads it again and says so, never
   * writing over what it has not read.
   */
  async #save(next: ReviewState): Promise<void> {
    const read = this.#state;
    if (read === undefined) throw new Error("the review's state is written before it was read");
    let kept: ReviewState;
    try {
      kept = (await this.#io.machine<Json>(
        MACHINE.stateSet,
        next as unknown as Json,
        read as unknown as Json,
      )) as unknown as ReviewState;
    } catch (error: unknown) {
      if (!message(error).includes(STATE_CHANGED)) throw error;
      this.#state = undefined;
      await this.#stateRead();
      this.#snapshot();
      throw new Error(CHANGED_ELSEWHERE);
    }
    this.#state = kept;
  }

  async #view(path: string, full: boolean): Promise<ViewAnswer> {
    const state = await this.#stateRead();
    return (await this.#io.machine<Json>(
      MACHINE.view,
      state.scope as unknown as Json,
      path,
      full,
    )) as unknown as ViewAnswer;
  }

  #commentById(id: number): Comment | ElementComment {
    const state = this.#state!;
    const comment =
      state.comments.find((one) => one.id === id) ?? state.elements.find((one) => one.id === id);
    if (comment === undefined) throw new Error(`コメント ${String(id)} はありません。`);
    return comment;
  }

  async #set(name: string, value: Json | undefined): Promise<void> {
    const state = this.#state!;
    switch (name) {
      case "list":
        if (value !== "tree" && value !== "paths") throw new Error("list must be tree or paths");
        await this.#save({ ...state, list: value });
        break;
      case "mode":
        if (value !== "review" && value !== "single") throw new Error("mode must be review or single");
        await this.#save({ ...state, mode: value });
        break;
      case "sinceViewed":
      case "onlyUnviewed":
        if (typeof value !== "boolean") throw new Error(`${name} must be true or false`);
        await this.#save({ ...state, [name]: value });
        break;
      case "layout":
        if (value !== "inline" && value !== "split") throw new Error("layout must be inline or split");
        await this.#io.setLayout(value);
        this.#layout = value;
        break;
      default:
        throw new Error(`the review has no setting "${name}"`);
    }
    this.#snapshot();
  }

  #scopeOf(args: Readonly<Record<string, Json>>): Scope {
    const kind = args.kind;
    if (kind === "branch" || kind === "uncommitted") return { kind };
    if (kind === "revision") return { kind, revision: text(args.revision, "revision") };
    throw new Error("scope must be branch, uncommitted or revision");
  }

  async #setScope(scope: Scope, recent: readonly string[]): Promise<void> {
    const state = this.#state!;
    await this.#save({ ...state, scope, recent });
    this.#files = undefined;
    this.#error = undefined;
    this.#snapshot();
    this.#tellFiles();
    if (this.#shown) await this.#io.machine(MACHINE.follow, scope as unknown as Json);
    else await this.#reread();
  }

  /**
   * A base the person wrote. It is read before it is taken: one the core
   * refuses (no such branch) is refused where it was written, and the review
   * stays as it is.
   */
  async #revision(written: string): Promise<void> {
    const state = this.#state!;
    const revision = written.trim();
    if (revision === "") throw new Error("ブランチ名かリビジョンを書いてください。");
    const scope: Scope = { kind: "revision", revision };
    try {
      await this.#io.machine(MACHINE.files, scope as unknown as Json);
    } catch (error: unknown) {
      throw new Error(`「${revision}」とは比べられません: ${message(error)}`);
    }
    await this.#setScope(
      scope,
      [revision, ...state.recent.filter((one) => one !== revision)].slice(0, 10),
    );
  }

  async #reread(): Promise<void> {
    const state = this.#state!;
    try {
      this.#files = (await this.#io.machine<Json>(
        MACHINE.files,
        state.scope as unknown as Json,
        true,
      )) as unknown as FilesAnswer;
      this.#error = undefined;
    } catch (error: unknown) {
      this.#files = undefined;
      this.#error = message(error);
    }
    this.#tellFiles();
  }

  /**
   * A new comment on new-side lines `start`–`end` (one-based) of `path`:
   * kept pending in review mode, sent at once in single mode or as a
   * question. Answers the Agent's name when it was sent.
   */
  async #comment(args: Readonly<Record<string, Json>>): Promise<Json> {
    const state = this.#state!;
    const path = text(args.path, "path");
    const body = text(args.body, "body");
    const kind = args.kind === "question" ? "question" : "comment";
    const start = whole(args.start, "start", 1);
    const end = whole(args.end, "end", start);
    if (body.trim() === "") throw new Error("何も書かれていません。");
    const view = await this.#view(path, args.full === true);
    const from = view.lines.findIndex((line) => line.n === start);
    const to = view.lines.findIndex((line) => line.n === end);
    if (from < 0 || to < 0) throw new Error(`${path} の ${String(start)}–${String(end)} 行は差分にありません。`);
    const comment: Comment = {
      ...rangeOf(view.lines, from, to),
      id: state.nextId,
      path,
      body,
      kind,
      state: "pending",
    };
    const now = kind === "question" || state.mode === "single";
    let kept = comment;
    if (now) {
      const agent = await this.#recipient();
      await this.#io.send(agent.id, commentMessage(this.#io.texts(), this.#root, comment));
      kept = { ...comment, state: "sent", sentAt: Date.now() };
    }
    await this.#save({ ...state, nextId: state.nextId + 1, comments: [...state.comments, kept] });
    this.#snapshot();
    return now ? this.#agent!.name : null;
  }

  /**
   * The Workspace's Agents and the one a send goes to: the person's choice
   * (the Workspace's storage) while it is one of them, else the one beside
   * the Workspace's pages.
   */
  async #agentsRead(): Promise<void> {
    const [agents, chosen, beside] = await Promise.all([
      this.#io.agents(),
      this.#io.chosenAgent(),
      this.#io.beside(),
    ]);
    this.#agents = agents;
    this.#agent =
      agents.find((one) => one.id === chosen) ??
      (beside === undefined ? undefined : (agents.find((one) => one.id === beside.id) ?? beside));
  }

  /** The Agent a send goes to now; with none, the refusal saying what to do. */
  async #recipient(): Promise<AgentRef> {
    await this.#agentsRead();
    if (this.#agent === undefined) {
      this.#snapshot();
      throw new Error(this.#agents.length === 0 ? NO_AGENT : CHOOSE_AGENT);
    }
    return this.#agent;
  }

  /**
   * The person picks an element in DevHub's browser for a comment: DevHub
   * shows its browser for the pick, and the page is shown again after,
   * picked or not. The element picked is kept until its comment is written
   * or dropped (the snapshot's `picked`). Answers it, or `null` when none
   * was picked.
   */
  async #pickElement(): Promise<Json> {
    let picked: PickedElement | undefined;
    try {
      picked = await this.#io.pickElement();
    } catch (error) {
      // The pick's refusal is the answer; showing the page again failing is said on its own.
      void this.#io.showPage().catch((shown: unknown) => this.#fail(shown));
      throw error;
    }
    if (picked !== undefined) {
      this.#picked = picked;
      this.#snapshot();
    }
    await this.#io.showPage();
    return (picked ?? null) as unknown as Json;
  }

  /**
   * A new comment on an element the person picked: kept pending in review
   * mode, sent at once in single mode. Answers the Agent's name when it was
   * sent.
   */
  async #elementComment(args: Readonly<Record<string, Json>>): Promise<Json> {
    const state = this.#state!;
    const element = parseElement(args.element, "element");
    const body = text(args.body, "body");
    if (body.trim() === "") throw new Error("何も書かれていません。");
    const comment: ElementComment = { id: state.nextId, element, body, state: "pending" };
    const now = state.mode === "single";
    let kept = comment;
    if (now) {
      const agent = await this.#recipient();
      await this.#io.send(agent.id, elementMessage(this.#io.texts(), this.#root, comment));
      kept = { ...comment, state: "sent", sentAt: Date.now() };
    }
    await this.#save({ ...state, nextId: state.nextId + 1, elements: [...state.elements, kept] });
    this.#picked = undefined;
    this.#snapshot();
    return now ? this.#agent!.name : null;
  }

  /** The review: the overall comment and every pending comment, sent as one message. Answers the Agent's name. */
  async #submit(): Promise<Json> {
    const state = this.#state!;
    const pending = state.comments.filter((one) => one.state === "pending");
    const elements = state.elements.filter((one) => one.state === "pending");
    if (pending.length === 0 && elements.length === 0 && this.#summary.trim() === "") {
      throw new Error("送るコメントがありません。");
    }
    const agent = await this.#recipient();
    await this.#io.send(
      agent.id,
      submittedMessage(this.#io.texts(), this.#root, this.#summary, pending, elements),
    );
    const at = Date.now();
    await this.#save({
      ...state,
      comments: state.comments.map((one) =>
        one.state === "pending" ? { ...one, state: "sent", sentAt: at } : one,
      ),
      elements: state.elements.map((one) =>
        one.state === "pending" ? { ...one, state: "sent", sentAt: at } : one,
      ),
    });
    this.#summary = "";
    this.#snapshot();
    return agent.name;
  }
}
