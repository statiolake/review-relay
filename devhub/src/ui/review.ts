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
} from "../machine/protocol.js";
import {
  agentLink,
  FRAME_ID,
  parseRequest,
  type Draft,
  type FrameEvent,
  type Hello,
  type Layout,
  type Snapshot,
} from "./frame.js";
import {
  commentMessage,
  elementMessage,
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

function commentById(state: ReviewState, id: number): Comment | ElementComment {
  const comment =
    state.comments.find((one) => one.id === id) ?? state.elements.find((one) => one.id === id);
  if (comment === undefined) throw new Error(`コメント ${String(id)} はありません。`);
  return comment;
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
  /** The changes of the review's state and what is sent of it, one at a time, each on the state the last one left. */
  #changes: Promise<unknown> = Promise.resolve();
  /** What the frame is writing, by its place. */
  readonly #drafts = new Map<string, Draft>();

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
    await this.#tell();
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
    this.#tellFiles(state.scope);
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
    answer(this.handle(request.op, request.args));
  }

  /** Runs `change` after the changes asked before it, on the state they left. */
  #inTurn<T>(change: (state: ReviewState) => Promise<T>): Promise<T> {
    const done = this.#changes.then(async () => change(await this.#stateRead()));
    this.#changes = done.catch(() => undefined);
    return done;
  }

  /** The state as `change` makes it, kept and told. */
  async #edit(change: (state: ReviewState) => ReviewState): Promise<void> {
    await this.#inTurn(async (state) => {
      await this.#save(change(state));
      await this.#tell();
    });
  }

  /**
   * A request of the frame's; its answer, or a rejection with the sentence
   * it shows. What it changed is told before it is answered: the frame shows
   * a press as done until then.
   */
  async handle(op: string, args: Readonly<Record<string, Json>>): Promise<Json> {
    // Every request works on the review as read: one that could not be read
    // is refused here, and nothing is written over it.
    await this.#stateRead();
    switch (op) {
      case "hello":
        return (await this.#hello()) as unknown as Json;
      case "view":
        return await this.#io.machine<Json>(
          MACHINE.view,
          args.scope ?? null,
          text(args.path, "path"),
          args.full === true,
          args.listing ?? null,
        );
      case "mark":
        await this.#io.machine(MACHINE.mark, args.scope ?? null, args.files ?? null, args.listing ?? null);
        return null;
      case "clearMarks":
        await this.#io.machine(MACHINE.clearMarks, args.scope ?? null);
        return null;
      case "chooseBase":
        await this.#io.machine(MACHINE.chooseBase, text(args.base, "base"));
        return null;
      case "reread":
        await this.#reread();
        return null;
      case "set":
        await this.#set(text(args.name, "name"), args.value);
        return null;
      case "scope":
        await this.#setScope(this.#scopeOf(args));
        return null;
      case "revision":
        await this.#revision(text(args.revision, "revision"));
        return null;
      case "forget": {
        const revision = text(args.revision, "revision");
        await this.#edit((now) => ({ ...now, recent: now.recent.filter((one) => one !== revision) }));
        return null;
      }
      case "comment":
        return await this.#comment(args);
      case "draft":
        this.#draft(args.draft);
        return null;
      case "edit": {
        const id = whole(args.id, "id", 1);
        const body = text(args.body, "body");
        await this.#edit((now) => {
          if (commentById(now, id).state !== "pending") throw new Error("送信済みのコメントは編集できません。");
          return {
            ...now,
            comments: now.comments.map((one) => (one.id === id ? { ...one, body } : one)),
            elements: now.elements.map((one) => (one.id === id ? { ...one, body } : one)),
          };
        });
        return null;
      }
      case "delete": {
        const id = whole(args.id, "id", 1);
        await this.#edit((now) => {
          commentById(now, id);
          return {
            ...now,
            comments: now.comments.filter((one) => one.id !== id),
            elements: now.elements.filter((one) => one.id !== id),
          };
        });
        return null;
      }
      case "deleteComments":
        await this.#edit((now) => ({ ...now, comments: [], elements: [] }));
        return null;
      case "pickElement":
        return await this.#pickElement();
      case "elementComment":
        return await this.#elementComment(args);
      case "dropPicked":
        this.#picked = undefined;
        await this.#tell();
        return null;
      case "summary":
        this.#summary = text(args.text, "text");
        return null;
      case "submit":
        this.#summary = text(args.summary, "summary");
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
        await this.#tell();
        return null;
      case "chooseAgent": {
        const id = text(args.id, "id");
        await this.#agentsRead();
        const agent = this.#agents.find((one) => one.id === id);
        if (agent === undefined) {
          await this.#tell();
          throw new Error("その Agent はもうこのワークスペースにいません。");
        }
        await this.#io.chooseAgent(id);
        this.#agent = agent;
        await this.#tell();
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
      drafts: [...this.#drafts.values()],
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
  async #tell(): Promise<void> {
    this.#post({ type: "snapshot", snapshot: await this.#snapshotOf() });
  }

  #tellFiles(scope: Scope): void {
    const left = (this.#files?.files ?? []).filter(toView).length;
    this.#page.setBadge(left === 0 ? undefined : left);
    this.#post({ type: "files", scope, files: this.#files ?? null, error: this.#error ?? null });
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
      await this.#tell();
      throw new Error(CHANGED_ELSEWHERE);
    }
    this.#state = kept;
  }

  async #set(name: string, value: Json | undefined): Promise<void> {
    switch (name) {
      case "list":
        if (value !== "tree" && value !== "paths") throw new Error("list must be tree or paths");
        await this.#edit((state) => ({ ...state, list: value }));
        break;
      case "mode":
        if (value !== "review" && value !== "single") throw new Error("mode must be review or single");
        await this.#edit((state) => ({ ...state, mode: value }));
        break;
      case "sinceViewed":
      case "onlyUnviewed":
        if (typeof value !== "boolean") throw new Error(`${name} must be true or false`);
        await this.#edit((state) => ({ ...state, [name]: value }));
        break;
      case "layout":
        if (value !== "inline" && value !== "split") throw new Error("layout must be inline or split");
        await this.#io.setLayout(value);
        this.#layout = value;
        await this.#tell();
        break;
      default:
        throw new Error(`the review has no setting "${name}"`);
    }
  }

  /** Keeps what the frame is writing at a place; with no text, lets go of it. */
  #draft(value: Json | undefined): void {
    const draft = value as unknown as Draft | null | undefined;
    if (typeof draft?.text !== "string" || typeof draft.place !== "object") throw new Error("draft must be a place and its text");
    const { place } = draft;
    const key = JSON.stringify(place.kind === "element" ? place.kind : place);
    if (draft.text === "") this.#drafts.delete(key);
    else this.#drafts.set(key, draft);
  }

  #scopeOf(args: Readonly<Record<string, Json>>): Scope {
    const kind = args.kind;
    if (kind === "branch" || kind === "uncommitted") return { kind };
    if (kind === "revision") return { kind, revision: text(args.revision, "revision") };
    throw new Error("scope must be branch, uncommitted or revision");
  }

  /** Takes `scope`, and follows it: what was read of it before (`files`) is told at once. */
  async #setScope(scope: Scope, recent?: readonly string[], files?: FilesAnswer): Promise<void> {
    await this.#edit((state) => ({ ...state, scope, recent: recent ?? state.recent }));
    this.#files = files;
    this.#error = undefined;
    if (files !== undefined) this.#tellFiles(scope);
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
    let files: FilesAnswer;
    try {
      files = (await this.#io.machine<Json>(MACHINE.files, scope as unknown as Json)) as unknown as FilesAnswer;
    } catch (error: unknown) {
      throw new Error(`「${revision}」とは比べられません: ${message(error)}`);
    }
    await this.#setScope(
      scope,
      [revision, ...state.recent.filter((one) => one !== revision)].slice(0, 10),
      files,
    );
  }

  /** Has the scope's files read again: told (`changed`) while the page is shown and follows them, else read here. */
  async #reread(): Promise<void> {
    const { scope } = this.#state!;
    if (this.#shown) {
      await this.#io.machine(MACHINE.reread, scope as unknown as Json);
      return;
    }
    let files: FilesAnswer | undefined;
    let refused: string | undefined;
    try {
      files = (await this.#io.machine<Json>(MACHINE.files, scope as unknown as Json)) as unknown as FilesAnswer;
    } catch (error: unknown) {
      refused = message(error);
    }
    // Another scope was chosen meanwhile: its own files are told.
    if (!sameScope(scope, this.#state!.scope)) return;
    this.#files = files;
    this.#error = refused;
    this.#tellFiles(scope);
  }

  /**
   * A new comment on lines `start`–`end` (one-based) of a side of `path`,
   * quoted as the frame draws them: kept pending in review mode, sent at
   * once in single mode or as a question. Answers the Agent's name when it
   * was sent.
   */
  async #comment(args: Readonly<Record<string, Json>>): Promise<Json> {
    const start = whole(args.start, "start", 1);
    const written = {
      path: text(args.path, "path"),
      side: args.side === "old" ? "old" : "new",
      start,
      end: whole(args.end, "end", start),
      quote: text(args.quote, "quote"),
      body: text(args.body, "body"),
      kind: args.kind === "question" ? "question" : "comment",
    } as const;
    if (written.body.trim() === "") throw new Error("何も書かれていません。");
    return await this.#inTurn(async (state) => {
      const comment: Comment = { ...written, id: state.nextId, state: "pending" };
      const to =
        written.kind === "question" || state.mode === "single"
          ? await this.#send(() => commentMessage(this.#io.texts(), this.#root, comment))
          : null;
      const kept: Comment = to === null ? comment : { ...comment, state: "sent", sentAt: Date.now() };
      await this.#save({ ...state, nextId: state.nextId + 1, comments: [...state.comments, kept] });
      await this.#tell();
      return to;
    });
  }

  /** Sends to the Agent a send goes to now, and answers its name. */
  async #send(message: () => string): Promise<string> {
    const agent = await this.#recipient();
    await this.#io.send(agent.id, message());
    return agent.name;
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
      await this.#tell();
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
      await this.#tell();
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
    const element = parseElement(args.element, "element");
    const body = text(args.body, "body");
    if (body.trim() === "") throw new Error("何も書かれていません。");
    return await this.#inTurn(async (state) => {
      const comment: ElementComment = { id: state.nextId, element, body, state: "pending" };
      const to =
        state.mode === "single"
          ? await this.#send(() => elementMessage(this.#io.texts(), this.#root, comment))
          : null;
      const kept: ElementComment = to === null ? comment : { ...comment, state: "sent", sentAt: Date.now() };
      await this.#save({ ...state, nextId: state.nextId + 1, elements: [...state.elements, kept] });
      this.#picked = undefined;
      await this.#tell();
      return to;
    });
  }

  /** The review: the overall comment and every pending comment, sent as one message. Answers the Agent's name. */
  async #submit(): Promise<Json> {
    return await this.#inTurn(async (state) => {
      const summary = this.#summary;
      const pending = state.comments.filter((one) => one.state === "pending");
      const elements = state.elements.filter((one) => one.state === "pending");
      if (pending.length === 0 && elements.length === 0 && summary.trim() === "") {
        throw new Error("送るコメントがありません。");
      }
      const to = await this.#send(() => submittedMessage(this.#io.texts(), this.#root, summary, pending, elements));
      const sentAt = Date.now();
      const sent = <T extends Comment | ElementComment>(one: T): T =>
        one.state === "pending" ? { ...one, state: "sent", sentAt } : one;
      await this.#save({ ...state, comments: state.comments.map(sent), elements: state.elements.map(sent) });
      // Written on while it was sent: that is not sent.
      if (this.#summary === summary) this.#summary = "";
      await this.#tell();
      return to;
    });
  }
}
