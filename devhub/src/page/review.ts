/**
 * The review as the page has it: what the part said last (the truth), and
 * over it what the person did since that the part has not answered yet. A
 * press changes what is shown at once; the part's answer takes its place,
 * and a refusal takes it back and rejects with the sentence to show. No DOM:
 * whatever draws the review reads `shown` when `changed` is called.
 */
import type { Json } from "@devhub/api";
import type {
  Comment,
  DiffInfo,
  ElementComment,
  FilesAnswer,
  Located,
  PickedElement,
  ReviewFile,
  Revision,
  Scope,
  ViewAnswer,
} from "../machine/protocol.js";
import type { Draft, FilesShown, FilesTold, Hello, Layout, Place, Snapshot } from "../ui/frame.js";
import { rangeOf } from "../ui/lines.js";
import { Drafts } from "./drafts.js";
import { ordered } from "./tree.js";
import { viewKey, Views } from "./views.js";

/** A comment on its way: `sending` until the Agent has it, `arriving` until the part has kept it. */
type OnItsWay<T extends { state: string }> = Omit<T, "state"> & {
  readonly state: T["state"] | "sending";
  readonly arriving?: true;
};
export type CommentShown = OnItsWay<Comment>;
export type ElementShown = OnItsWay<ElementComment>;

export interface Shown {
  readonly snapshot: Omit<Snapshot, "comments" | "elements">;
  readonly comments: readonly CommentShown[];
  readonly elements: readonly ElementShown[];
  /** The scope's files as last read; none while it is read for the first time, or refused (`error`). */
  readonly files: readonly ReviewFile[];
  readonly diff: DiffInfo | null;
  readonly operation: string;
  readonly error: string | null;
  /** Where the comments' lines are in these files, by the comments' ids (`placed`). */
  readonly located: Readonly<Record<string, Located>>;
  /** The scope's files are not read yet. */
  readonly unread: boolean;
  /** The requests out, by name: what to draw as being done. */
  readonly busy: ReadonlySet<string>;
  /** The base being chosen (`chooseBase`), "" for the automatic one. */
  readonly choosing: string | null;
}

export type Ask = (op: string, args?: Readonly<Record<string, Json>>) => Promise<Json>;
type Change = (shown: Shown) => Shown;

interface Out {
  readonly op: string;
  readonly change: Change;
}

/** A comment at the lines it is on now; one written since the files were read is where it was written. */
export function placed(comment: CommentShown, located: Shown["located"]): CommentShown & { readonly outdated?: boolean } {
  return { ...comment, ...located[String(comment.id)] };
}

const asJson = (value: unknown): Json => value as Json;

export class Review {
  readonly #ask: Ask;
  readonly #changed: () => void;
  readonly #known = new Map<string, FilesShown>();
  readonly #views = new Views();
  readonly #out = new Set<Out>();
  readonly drafts: Drafts;
  #snapshot: Snapshot | undefined;
  #shown: Shown | undefined;
  #nextId = -1;
  #agentsAsked = 0;

  /** `changed`: `shown` is another now. `refused`: a request nothing waits for was refused. */
  constructor(ask: Ask, changed: () => void, refused: (error: unknown) => void) {
    this.#ask = ask;
    this.#changed = changed;
    this.drafts = new Drafts((draft) => {
      this.#ask("draft", { draft: asJson(draft) }).catch(refused);
    });
  }

  // --- what the part says ------------------------------------------------------

  hello(hello: Hello): void {
    this.#snapshot = hello.snapshot;
    this.drafts.take(hello.writing.drafts);
    const { files, error, located } = hello;
    if (files !== null || error !== null) this.#known.set(hello.snapshot.scope.kind, { files, error, located });
    this.#told();
  }

  snapshot(snapshot: Snapshot): void {
    this.#snapshot = snapshot;
    this.#told();
  }

  files({ scope, files, error, located }: FilesTold): void {
    this.#known.set(scope.kind, { files, error, located });
    this.#told();
  }

  #told(): void {
    this.#shown = undefined;
    this.#changed();
  }

  get shown(): Shown {
    return (this.#shown ??= this.#derive());
  }

  #derive(): Shown {
    const snapshot = this.#snapshot;
    if (snapshot === undefined) throw new Error("the review is drawn before it was read");
    let shown = this.#in({
      snapshot,
      comments: snapshot.comments,
      elements: snapshot.elements,
      files: [],
      diff: null,
      operation: "",
      error: null,
      located: {},
      unread: true,
      busy: new Set([...this.#out].map((one) => one.op)),
      choosing: null,
    });
    for (const one of this.#out) shown = one.change(shown);
    return shown;
  }

  #answer(shown: Shown): FilesAnswer | null {
    return this.#known.get(shown.snapshot.scope.kind)?.files ?? null;
  }

  /** `shown` with its scope's files as known: read before in another moment, they are shown until they are read again. */
  #in(shown: Shown): Shown {
    const known = this.#known.get(shown.snapshot.scope.kind);
    return {
      ...shown,
      files: known?.files?.files ?? [],
      diff: known?.files?.diff ?? null,
      operation: known?.files?.operation ?? "",
      error: known?.error ?? null,
      located: known?.located ?? {},
      unread: known === undefined,
    };
  }

  // --- what the person does ----------------------------------------------------

  async #do<T extends Json>(
    op: string,
    args: Readonly<Record<string, Json>> = {},
    change: Change = (shown) => shown,
  ): Promise<T> {
    const out: Out = { op, change };
    this.#out.add(out);
    this.#told();
    try {
      return (await this.#ask(op, args)) as T;
    } finally {
      this.#out.delete(out);
      this.#told();
    }
  }

  /** Whether `op` is out: a second press of it is the first one's. */
  busy(op: string): boolean {
    return [...this.#out].some((one) => one.op === op);
  }

  async set(name: "list" | "mode" | "onlyUnviewed" | "sinceViewed" | "layout" | "wrap", value: string | boolean): Promise<void> {
    await this.#do("set", { name, value }, (shown) => ({
      ...shown,
      snapshot: { ...shown.snapshot, [name]: value } as Shown["snapshot"] & { layout: Layout },
    }));
  }

  async scope(scope: Scope): Promise<void> {
    await this.#do("scope", asJson(scope) as Record<string, Json>, (shown) =>
      this.#in({ ...shown, snapshot: { ...shown.snapshot, scope } }),
    );
  }

  async chooseBase(base: string): Promise<void> {
    await this.#do("chooseBase", { base }, (shown) => ({ ...shown, choosing: base }));
  }

  /** The branches, tags and commits to choose a base from, by what their names hold. */
  async revisions(text: string): Promise<readonly Revision[]> {
    return (await this.#ask("revisions", { text })) as unknown as readonly Revision[];
  }

  async reread(): Promise<void> {
    if (!this.busy("reread")) await this.#do("reread");
  }

  /** Marks the files of `paths` viewed as they are listed now, or not viewed. */
  async mark(paths: readonly string[], viewed: boolean): Promise<void> {
    const marked = new Set(paths);
    const { snapshot, files } = this.shown;
    await this.#do(
      "mark",
      {
        ...this.#listing(this.shown),
        scope: asJson(snapshot.scope),
        files: files
          .filter((file) => marked.has(file.path))
          .map((file) => ({ path: file.path, hash: viewed ? file.hash : "" })),
      },
      (shown) => this.#viewed(shown, snapshot.scope, (file) => (marked.has(file.path) ? viewed : undefined)),
    );
  }

  async clearMarks(): Promise<void> {
    const { scope } = this.shown.snapshot;
    await this.#do("clearMarks", { scope: asJson(scope) }, (shown) => this.#viewed(shown, scope, () => false));
  }

  /** `shown` with its files marked, or not, as `mark` says; `undefined` leaves one as it is. */
  #viewed(shown: Shown, scope: Scope, mark: (file: ReviewFile) => boolean | undefined): Shown {
    if (shown.snapshot.scope.kind !== scope.kind) return shown;
    return {
      ...shown,
      files: shown.files.map((file) => {
        const viewed = mark(file);
        if (viewed === undefined) return file;
        const { viewed: _, ...rest } = file;
        return viewed ? { ...rest, viewed: "viewed" } : rest;
      }),
    };
  }

  /**
   * Adds what is written at `place`, or sends it, or saves it over the
   * comment edited. The words leave their place at once, so a second press
   * has nothing to send; refused, they are back there. Answers the Agent's
   * name when it was sent.
   */
  async submit(place: Place, view?: ViewAnswer): Promise<string | null> {
    const body = this.drafts.text(place);
    if (body.trim() === "") return null;
    const request = this.#submission(place, body, view);
    this.drafts.write(place, "");
    try {
      return await request();
    } catch (error) {
      this.drafts.putBack(place, body);
      this.#told();
      throw error;
    }
  }

  #submission(place: Place, body: string, view: ViewAnswer | undefined): () => Promise<string | null> {
    if (place.kind === "edit") {
      const { id } = place;
      const edited = <T extends { id: number; body: string }>(one: T): T => (one.id === id ? { ...one, body } : one);
      return () =>
        this.#do("edit", { id, body }, (shown) => ({
          ...shown,
          comments: shown.comments.map(edited),
          elements: shown.elements.map(edited),
        }));
    }
    const now = this.shown.snapshot.mode === "single" || (place.kind === "lines" && place.ask === "question");
    // Told before it is answered: once the part has kept one more, that is the comment, and not this.
    const before = new Set([...this.#snapshot!.comments, ...this.#snapshot!.elements].map((one) => one.id));
    const kept = (shown: Shown): boolean =>
      [...shown.comments, ...shown.elements].some((one) => one.arriving === undefined && one.body === body && !before.has(one.id));
    const onItsWay = { id: this.#nextId--, body, state: now ? "sending" : "pending", arriving: true } as const;
    if (place.kind === "element") {
      const { element } = place;
      return () =>
        this.#do("elementComment", { element: asJson(element), body }, (shown) => ({
          ...shown,
          snapshot: { ...shown.snapshot, picked: null },
          elements: kept(shown) ? shown.elements : [...shown.elements, { ...onItsWay, element }],
        }));
    }
    const { path, ask: kind } = place;
    const range = this.#range(place, view);
    return () =>
      this.#do("comment", { path, body, kind, ...(asJson(range) as Record<string, Json>) }, (shown) => ({
        ...shown,
        comments: kept(shown) ? shown.comments : [...shown.comments, { ...onItsWay, path, kind, ...range }],
      }));
  }

  /** The place's lines, quoted from the view they are on. */
  #range(place: Extract<Place, { kind: "lines" }>, view: ViewAnswer | undefined) {
    const lines = view?.path === place.path ? view.lines : [];
    const on = place.side === "new" ? "n" : "o";
    const from = lines.findIndex((line) => line[on] === place.start);
    const to = lines.findIndex((line) => line[on] === place.end);
    if (from >= 0 && to >= 0) return rangeOf(lines, from, to);
    // The same lines as a comment has: what it quotes, when the file is not drawn or no longer has them.
    const same = this.shown.comments.find(
      (one) => one.path === place.path && one.side === place.side && one.start === place.start && one.end === place.end,
    );
    if (same === undefined) {
      throw new Error(`${place.path} の ${String(place.start)}–${String(place.end)} 行は、いまの差分にありません。`);
    }
    const { side, start, end, quote, before, after } = same;
    return { side, start, end, quote, ...(before && { before }), ...(after && { after }) };
  }

  async remove(id: number): Promise<void> {
    await this.#do("delete", { id }, (shown) => ({
      ...shown,
      comments: shown.comments.filter((one) => one.id !== id),
      elements: shown.elements.filter((one) => one.id !== id),
    }));
  }

  async removeAll(): Promise<void> {
    await this.#do("deleteComments", {}, (shown) => ({ ...shown, comments: [], elements: [] }));
  }

  async dropPicked(): Promise<void> {
    await this.#do("dropPicked", {}, (shown) => ({ ...shown, snapshot: { ...shown.snapshot, picked: null } }));
  }

  /** Sends the review; `null` while it is being sent already. Its comments are sent only once the Agent has them. */
  async send(summary: string): Promise<string | null> {
    if (this.busy("submit")) return null;
    const { comments, elements } = this.shown;
    const going = new Set([...comments, ...elements].filter((one) => one.state === "pending").map((one) => one.id));
    const sending = <T extends { id: number; state: string }>(one: T): T =>
      going.has(one.id) && one.state === "pending" ? { ...one, state: "sending" } : one;
    return await this.#do("submit", { summary }, (shown) => ({
      ...shown,
      comments: shown.comments.map(sending),
      elements: shown.elements.map(sending),
    }));
  }

  /** The Workspace's Agents asked again, unless they were a moment ago. */
  async agents(): Promise<void> {
    if (Date.now() - this.#agentsAsked < 10_000) return;
    this.#agentsAsked = Date.now();
    await this.#ask("agents");
  }

  async chooseAgent(id: string): Promise<void> {
    await this.#do("chooseAgent", { id }, (shown) => {
      const agent = shown.snapshot.agents.find((one) => one.id === id);
      return agent === undefined
        ? shown
        : { ...shown, snapshot: { ...shown.snapshot, agent: { ...agent, link: shown.snapshot.agent?.link ?? null } } };
    });
  }

  /** The person picks an element in DevHub's browser; `null` when they picked none. */
  async pickElement(): Promise<PickedElement | null> {
    return (await this.#ask("pickElement")) as unknown as PickedElement | null;
  }

  // --- a file's view -----------------------------------------------------------

  file(path: string | null): ReviewFile | undefined {
    return this.shown.files.find((file) => file.path === path);
  }

  /** Whether the file is drawn as the whole diff, not only what changed since it was viewed. */
  full(path: string): boolean {
    return !(this.shown.snapshot.sinceViewed && this.file(path)?.viewed === "changed");
  }

  /** What the file's view is of now: another key is another view. */
  viewKey(path: string): string {
    const { scope } = this.shown.snapshot;
    return viewKey(this.#answer(this.shown), scope.kind, path, this.file(path), this.full(path));
  }

  /**
   * The file's content and what it is compared with, as the diff has them
   * now: another one is news. How much of it is drawn (`full`), and whether
   * it is viewed, are the person's to change and are not in it.
   */
  contentKey(path: string): string {
    const file = this.file(path);
    const diff = this.#answer(this.shown)?.diff;
    const { kind } = this.shown.snapshot.scope;
    return JSON.stringify(file === undefined ? [kind] : [diff?.args, diff?.base?.commit, file.status, file.oldPath, file.hash]);
  }

  /** The file's view as it is now, if it was read. */
  view(path: string): ViewAnswer | undefined {
    return this.#views.get(this.viewKey(path));
  }

  async readView(path: string): Promise<ViewAnswer> {
    const { snapshot } = this.shown;
    const args = {
      ...this.#listing(this.shown),
      scope: asJson(snapshot.scope),
      path,
      full: this.full(path),
    };
    return this.#views.read(this.viewKey(path), this.file(path)?.hash, async () =>
      (await this.#ask("view", args)) as unknown as ViewAnswer,
    );
  }

  #listing(shown: Shown): Record<string, Json> {
    const listing = this.#answer(shown)?.listing;
    return listing === undefined ? {} : { listing };
  }

  /** Reads the views beside `path` in the list, which the next press is most often for. */
  async readBeside(path: string): Promise<void> {
    const files = ordered(this.shown.files, this.shown.snapshot);
    const at = files.findIndex((file) => file.path === path);
    if (at < 0) return;
    for (const file of [files[at + 1], files[at - 1]]) {
      if (file === undefined || this.view(file.path) !== undefined) continue;
      // Refused, it is asked again and said when the file is opened.
      await this.readView(file.path).catch(() => undefined);
    }
  }
}

export type { Draft, Place };
