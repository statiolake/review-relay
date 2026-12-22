// The ui part's page against a fake page (its frame), a fake machine part and
// a fake Agent: what the frame asks and is told, following, the scope,
// sending, and navigation with the Editor.
import type { Json, Page, PageNode, Theme } from "@devhub/api";
import { describe, expect, it } from "vitest";
import type {
  Changed,
  FilesAnswer,
  ReviewFile,
  ReviewState,
  ViewAnswer,
} from "../src/machine/protocol.js";
import { FRAME_ID, type Hello } from "../src/ui/frame.js";
import { CHANGED_ELSEWHERE, CHOOSE_AGENT, NO_AGENT, ReviewPage, type AgentRef } from "../src/ui/review.js";

const TEXTS = {
  review_comment: "C ({ROOT}):\n{COMMENT}",
  review_submitted: "R ({ROOT}, {COUNT}):\n{SUMMARY}{COMMENTS}",
  review_question: "Q ({ROOT}):\n{COMMENT}",
};

const THEME: Theme = {
  kind: "dark",
  roles: {
    error: "#f00",
    warning: "#fa0",
    info: "#0af",
    hint: "#888",
    added: "#0f0",
    removed: "#f00",
    changed: "#fa0",
    accent: "#08f",
  },
  font: { family: '"Iosevka", monospace', size: 14 },
};

const STATE: ReviewState = {
  version: 1,
  scope: { kind: "uncommitted" },
  recent: [],
  list: "tree",
  sinceViewed: true,
  onlyUnviewed: false,
  mode: "review",
  nextId: 1,
  comments: [],
  elements: [],
};

const ELEMENT = {
  url: "https://app.example.test/settings",
  title: "Settings",
  selector: '[data-testid="save"]',
  xpath: "/html/body/button",
  tag: "button",
  text: "Save",
  box: { x: 100, y: 120, width: 140, height: 40 },
};

function file(path: string, over: Partial<ReviewFile> = {}): ReviewFile {
  return { path, status: "M", hash: `h-${path}`, added: 1, deleted: 1, ...over };
}

/** What a comment on a line of `a.ts` quotes. */
const QUOTE = { 1: " a", 2: "+B", 3: " c" };

const A_VIEW: ViewAnswer = {
  path: "a.ts",
  status: "M",
  changed: true,
  version: "1",
  lines: [
    { k: " ", o: 1, n: 1, t: "a" },
    { k: "-", o: 2, t: "b" },
    { k: "+", n: 2, t: "B" },
    { k: " ", o: 3, n: 3, t: "c" },
  ],
};

function filesOf(...files: ReviewFile[]): FilesAnswer {
  return { files, reviewed: {}, operation: "", listing: "l1", diff: { args: ["HEAD"], base: { name: "HEAD", commit: "abcdef0123", by: "name" } } };
}

type Told = { type: string } & Record<string, unknown>;

/** A page with its frame, a machine part and an Agent, all fakes, and what each was asked. */
async function shown(
  options: {
    files?: FilesAnswer;
    /** `false`: the Workspace has no Agent. */
    agent?: boolean;
    /** The Workspace's Agents (default: Claude, a1), and the one beside (default: the first). */
    agents?: readonly AgentRef[];
    beside?: AgentRef | undefined;
    /** The Agent chosen, as kept in the Workspace's storage. */
    chosen?: string;
    /** `state.get` refuses with this. */
    unreadable?: string;
    state?: Partial<ReviewState>;
    links?: boolean;
    /** A message reaches the Agent once this is done. */
    sending?: Promise<void>;
    picked?: typeof ELEMENT | "nothing" | "refused";
  } = {},
) {
  const followed: string[] = [];
  const calls: { method: string; args: Json[] }[] = [];
  const sent: { agent: string; text: string }[] = [];
  const trees: (readonly PageNode[])[] = [];
  const posts: Told[] = [];
  const badges: (number | string | undefined)[] = [];
  const failures: string[] = [];
  const opened: { file: string; line: number }[] = [];
  const editor: { at?: { file: string; line: number }; modified: boolean } = { modified: false };
  let layout: "inline" | "split" | undefined;
  let state: ReviewState = { ...STATE, ...options.state };
  const agents: readonly AgentRef[] =
    options.agent === false ? [] : (options.agents ?? [{ id: "a1", name: "Claude" }]);
  const beside = "beside" in options ? options.beside : agents[0];
  let chosen = options.chosen;
  let unreadable = options.unreadable;
  let files = options.files ?? filesOf(file("a.ts"));
  let frameListener: ((message: Json) => void) | undefined;
  const handlers: Record<string, () => void> = {};
  let pagesShown = 0;
  let picks = 0;
  const page = {
    render: (regions: readonly PageNode[]) => trees.push(regions),
    onAction: () => ({ dispose() {} }),
    onDidShow: (fn: () => void) => ((handlers.show = fn), { dispose() {} }),
    onDidHide: (fn: () => void) => ((handlers.hide = fn), { dispose() {} }),
    onDidClose: () => ({ dispose() {} }),
    setBadge: (badge: number | string | undefined) => badges.push(badge),
    reveal: () => undefined,
    frame: (id: string) => {
      expect(id).toBe(FRAME_ID);
      return {
        post: (message: Json) => posts.push(message as unknown as Told),
        onMessage: (fn: (message: Json) => void) => ((frameListener = fn), { dispose() {} }),
      };
    },
  } as unknown as Page;
  let review!: ReviewPage;
  const machine = async (method: string, ...args: Json[]): Promise<Json | undefined> => {
    calls.push({ method, args });
    switch (method) {
      case "state.get":
        if (unreadable !== undefined) throw new Error(unreadable);
        return state as unknown as Json;
      case "state.set":
        // As the machine part does: only over the state the page read.
        if (JSON.stringify(args[1]) !== JSON.stringify(state))
          throw new Error("the review's state changed since it was read");
        state = args[0] as unknown as ReviewState;
        return state as unknown as Json;
      case "follow":
        // As the machine part does: the scope read now, and told.
        review.changed({ workspace: "w1", scope: args[0], files } as unknown as Changed);
        return undefined;
      case "reread":
        review.changed({ workspace: "w1", scope: args[0], files } as unknown as Changed);
        return undefined;
      case "files":
        if ((args[0] as { revision?: string }).revision === "nowhere")
          throw new Error('there is no branch, tag or commit "nowhere"');
        return files as unknown as Json;
      case "view": {
        const path = args[1] as string;
        if (path === "a.ts") {
          return (args[2] === false
            ? { ...A_VIEW, sinceReview: true }
            : { ...A_VIEW, sinceLines: [2] }) as unknown as Json;
        }
        return { path, changed: true, version: "1", lines: [{ k: "+", n: 1, t: path }] };
      }
      default:
        return undefined;
    }
  };
  review = new ReviewPage(
    page,
    {
      machine: machine as never,
      beside: async () => beside,
      agents: async () => agents,
      chosenAgent: async () => chosen,
      chooseAgent: async (id) => {
        chosen = id;
      },
      send: async (agent, text) => {
        await options.sending;
        sent.push({ agent, text });
      },
      texts: () => TEXTS,
      theme: async () => THEME,
      layout: async () => layout ?? "split",
      setLayout: async (next) => {
        layout = next;
      },
      active: async () =>
        editor.at === undefined ? undefined : { workspace: "w1", ...editor.at },
      modified: async () => editor.modified,
      openEditor: async (path, line) => {
        opened.push({ file: path, line });
      },
      openLink:
        options.links === false
          ? undefined
          : async (url) => {
              followed.push(url);
            },
      pickElement: async () => {
        picks += 1;
        if (options.picked === "refused") throw new Error("There is no web page in front to comment on.");
        return options.picked === "nothing" ? undefined : (options.picked ?? ELEMENT);
      },
      showPage: async () => {
        pagesShown += 1;
      },
      log: { info: () => undefined, error: (text) => failures.push(text) },
    },
    "/work",
  );
  if (unreadable === undefined) await review.show();
  let nextId = 1;
  /** A request of the frame's, and its answer (a rejection carries the part's sentence). */
  const ask = async (op: string, args: Record<string, Json> = {}): Promise<Json> => {
    const id = nextId++;
    frameListener!({ type: "request", id, op, args });
    for (let tries = 0; tries < 1000; tries += 1) {
      const answer = posts.find((one) => one.type === "response" && one.id === id);
      if (answer !== undefined) {
        if ("error" in answer) throw new Error(answer.error as string);
        return answer.value as Json;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error(`no answer to ${op}`);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    ask,
    settle,
    calls,
    sent,
    followed,
    trees,
    posts,
    opened,
    editor,
    badges,
    failures,
    handlers,
    review,
    send: (message: Json) => frameListener!(message),
    told: (type: string) => posts.filter((one) => one.type === type),
    last: (type: string) => posts.filter((one) => one.type === type).at(-1),
    state: () => state,
    /** The state as kept, changed elsewhere (another page of the same folder). */
    setState: (next: ReviewState) => {
      state = next;
    },
    readable: () => {
      unreadable = undefined;
    },
    chosen: () => chosen,
    pagesShown: () => pagesShown,
    picks: () => picks,
    layout: () => layout,
    setFiles: (next: FilesAnswer) => {
      files = next;
    },
  };
}

describe("the review page", () => {
  it("draws one web frame of the extension's page", async () => {
    const t = await shown();
    expect(t.trees).toEqual([[{ type: "frame", id: FRAME_ID, source: { page: "index.html" } }]]);
  });

  it("follows the scope while shown, tells the frame the files and badges what is left, and unfollows when hidden", async () => {
    const t = await shown({ files: filesOf(file("a.ts"), file("b.ts", { viewed: "viewed" })) });
    expect(t.calls.map((c) => c.method).slice(0, 2)).toEqual(["state.get", "follow"]);
    expect(t.last("files")).toMatchObject({ files: { files: [{ path: "a.ts" }, { path: "b.ts" }] }, error: null });
    expect(t.badges.at(-1)).toBe(1);
    await t.review.hide();
    expect(t.calls.at(-1)?.method).toBe("unfollow");
  });

  it("answers hello with the review, the files, the theme and the Editor's font", async () => {
    const t = await shown();
    const hello = (await t.ask("hello")) as unknown as Hello;
    expect(hello.snapshot).toMatchObject({
      root: "/work",
      scope: { kind: "uncommitted" },
      mode: "review",
      layout: "split",
      agent: { id: "a1", name: "Claude", link: "devhub:agent/a1" },
      summary: "",
    });
    expect(hello.files?.files.map((f) => f.path)).toEqual(["a.ts"]);
    expect(hello.theme.font).toEqual({ family: '"Iosevka", monospace', size: 14 });
  });

  it("follows the Agent's devhub: link through DevHub (links.open), as its chips are", async () => {
    const t = await shown();
    expect(await t.ask("openAgent", { id: "a1" })).toBeNull();
    expect(t.followed).toEqual(["devhub:agent/a1"]);
    await expect(t.ask("openAgent", { id: "" })).rejects.toThrow("id must not be empty");
    expect(t.followed).toHaveLength(1);
  });

  it("draws the Agent with no link, and follows none, on a DevHub without links.open", async () => {
    const t = await shown({ links: false });
    const hello = (await t.ask("hello")) as unknown as Hello;
    expect(hello.snapshot.agent).toEqual({ id: "a1", name: "Claude", link: null });
    await expect(t.ask("openAgent", { id: "a1" })).rejects.toThrow("この DevHub は Agent へのリンクを開けません。");
    expect(t.followed).toEqual([]);
  });

  it("reads a file's view in the scope, the whole diff or since viewed", async () => {
    const t = await shown();
    const scope = { kind: "uncommitted" };
    await t.ask("view", { scope, path: "a.ts", full: false, listing: "l1" });
    await t.ask("view", { scope, path: "a.ts", full: true });
    expect(t.calls.filter((c) => c.method === "view").map((c) => c.args)).toEqual([
      [{ kind: "uncommitted" }, "a.ts", false, "l1"],
      [{ kind: "uncommitted" }, "a.ts", true, null],
    ]);
  });

  it("adds a range comment to the review in review mode, pending and not sent, quoting its lines", async () => {
    const t = await shown();
    expect(await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 2, quote: " a\n-b\n+B", body: "直す", kind: "comment" })).toBeNull();
    expect(t.sent).toEqual([]);
    expect(t.state().comments).toEqual([
      { id: 1, path: "a.ts", side: "new", start: 1, end: 2, quote: " a\n-b\n+B", body: "直す", kind: "comment", state: "pending" },
    ]);
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { comments: [{ id: 1, state: "pending" }] } });
  });

  it("sends a single comment at once in single mode, and a question whatever the mode", async () => {
    const t = await shown({ state: { mode: "single" } });
    expect(await t.ask("comment", { path: "a.ts", side: "new", start: 3, end: 3, quote: QUOTE[3], body: "ここ", kind: "comment" })).toBe("Claude");
    const q = await shown();
    expect(await q.ask("comment", { path: "a.ts", side: "new", start: 2, end: 2, quote: QUOTE[2], body: "なぜ?", kind: "question" })).toBe("Claude");
    expect(t.sent[0]!.text).toContain("C (/work):\n- a.ts:3");
    expect(q.sent[0]!.text).toContain("Q (/work):\n- a.ts:2");
    expect(q.state().comments[0]).toMatchObject({ kind: "question", state: "sent" });
  });

  it("refuses to send with no Agent in the Workspace, says to start one, and keeps nothing", async () => {
    const t = await shown({ agent: false, state: { mode: "single" } });
    await expect(t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "x", kind: "comment" })).rejects.toThrow(NO_AGENT);
    expect(NO_AGENT).toBe("このワークスペースに Agent がいません。Agent を起動してください。");
    expect(t.state().comments).toEqual([]);
    expect(t.failures).toEqual([`comment: ${NO_AGENT}`]);
  });

  it("offers the Workspace's Agents, the one beside chosen, and sends to the one the person chooses, kept", async () => {
    const two = [
      { id: "a1", name: "Claude" },
      { id: "a2", name: "Codex" },
    ];
    const t = await shown({ agents: two, state: { mode: "single" } });
    const hello = (await t.ask("hello")) as unknown as Hello;
    expect(hello.snapshot.agents).toEqual(two);
    expect(hello.snapshot.agent).toMatchObject({ id: "a1", name: "Claude" });
    expect(await t.ask("chooseAgent", { id: "a2" })).toBeNull();
    expect(t.chosen()).toBe("a2");
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { agent: { id: "a2", name: "Codex" } } });
    expect(await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "x", kind: "comment" })).toBe("Codex");
    expect(t.sent.map((one) => one.agent)).toEqual(["a2"]);
    await expect(t.ask("chooseAgent", { id: "gone" })).rejects.toThrow("その Agent はもうこのワークスペースにいません。");
    expect(t.chosen()).toBe("a2");
  });

  it("sends to the Agent beside when the one chosen is no longer in the Workspace", async () => {
    const t = await shown({ agents: [{ id: "a1", name: "Claude" }], chosen: "gone", state: { mode: "single" } });
    const hello = (await t.ask("hello")) as unknown as Hello;
    expect(hello.snapshot.agent).toMatchObject({ id: "a1" });
    expect(await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "x", kind: "comment" })).toBe("Claude");
  });

  it("asks the person to choose when the Workspace has Agents and none is beside or chosen", async () => {
    const t = await shown({
      agents: [
        { id: "a1", name: "Claude" },
        { id: "a2", name: "Codex" },
      ],
      beside: undefined,
      state: { mode: "single" },
    });
    const hello = (await t.ask("hello")) as unknown as Hello;
    expect(hello.snapshot.agent).toBeNull();
    await expect(t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "x", kind: "comment" })).rejects.toThrow(CHOOSE_AGENT);
    expect(t.sent).toEqual([]);
  });

  it("never writes over a review changed elsewhere since it was read: refuses, reads it again and keeps it", async () => {
    const t = await shown();
    await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "一", kind: "comment" });
    const elsewhere: ReviewState = {
      ...t.state(),
      nextId: 9,
      comments: [{ ...t.state().comments[0]!, id: 8, body: "よそ" }],
    };
    t.setState(elsewhere);
    await expect(t.ask("comment", { path: "a.ts", side: "new", start: 3, end: 3, quote: QUOTE[3], body: "二", kind: "comment" })).rejects.toThrow(
      CHANGED_ELSEWHERE,
    );
    expect(t.state()).toEqual(elsewhere);
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { comments: [{ id: 8, body: "よそ" }] } });
    // Read again, the next change goes on it.
    await t.ask("comment", { path: "a.ts", side: "new", start: 3, end: 3, quote: QUOTE[3], body: "二", kind: "comment" });
    expect(t.state().comments.map((one) => one.body)).toEqual(["よそ", "二"]);
  });

  it("refuses every request while the review cannot be read, writes nothing, and answers once it can", async () => {
    const t = await shown({ unreadable: "storage.json cannot be read" });
    await expect(t.ask("hello")).rejects.toThrow("storage.json cannot be read");
    await expect(t.ask("set", { name: "onlyUnviewed", value: true })).rejects.toThrow("storage.json cannot be read");
    await expect(t.ask("deleteComments")).rejects.toThrow("storage.json cannot be read");
    expect(t.calls.filter((one) => one.method === "state.set")).toEqual([]);
    t.readable();
    const hello = (await t.ask("hello")) as unknown as Hello;
    expect(hello.snapshot.scope).toEqual({ kind: "uncommitted" });
  });

  it("refuses an empty comment and one on no lines", async () => {
    const t = await shown();
    await expect(t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: " ", kind: "comment" })).rejects.toThrow("何も書かれていません");
    await expect(t.ask("comment", { path: "a.ts", side: "new", start: 3, end: 1, quote: "", body: "x" })).rejects.toThrow("end must be an integer of at least 3");
  });

  it("submits the pending comments with the overall comment as one message, and clears the overall comment", async () => {
    const t = await shown();
    await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "一", kind: "comment" });
    await t.ask("comment", { path: "a.ts", side: "new", start: 3, end: 3, quote: QUOTE[3], body: "二", kind: "comment" });
    await t.ask("summary", { text: "全" });
    expect(await t.ask("submit", { summary: "全体" })).toBe("Claude");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.text).toMatch(/^R \(\/work, 2\):\n全体\n\n- a\.ts:1[\s\S]*一[\s\S]*- a\.ts:3[\s\S]*二/u);
    expect(t.state().comments.map((c) => c.state)).toEqual(["sent", "sent"]);
    expect(((await t.ask("hello")) as unknown as Hello).snapshot.summary).toBe("");
    await expect(t.ask("submit", { summary: "" })).rejects.toThrow("送るコメントがありません");
  });

  it("takes the frame's changes one at a time, each on the state the last one left", async () => {
    const t = await shown();
    await Promise.all([
      t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "一", kind: "comment" }),
      t.ask("comment", { path: "a.ts", side: "new", start: 3, end: 3, quote: QUOTE[3], body: "二", kind: "comment" }),
      t.ask("set", { name: "mode", value: "single" }),
    ]);
    expect(t.state().comments.map((c) => [c.id, c.body])).toEqual([[1, "一"], [2, "二"]]);
    expect(t.state()).toMatchObject({ nextId: 3, mode: "single" });
  });

  it("edits a pending comment, refuses to edit a sent one, and deletes either", async () => {
    const t = await shown({
      state: {
        nextId: 3,
        comments: [
          { id: 1, path: "a.ts", side: "new", start: 1, end: 1, quote: " a", body: "old", kind: "comment", state: "pending" },
          { id: 2, path: "a.ts", side: "new", start: 3, end: 3, quote: " c", body: "done", kind: "comment", state: "sent", sentAt: 5 },
        ],
      },
    });
    await t.ask("edit", { id: 1, body: "new" });
    expect(t.state().comments[0]!.body).toBe("new");
    await expect(t.ask("edit", { id: 2, body: "x" })).rejects.toThrow("送信済み");
    await t.ask("delete", { id: 2 });
    expect(t.state().comments.map((c) => c.id)).toEqual([1]);
    await expect(t.ask("delete", { id: 9 })).rejects.toThrow("コメント 9 はありません");
    await t.ask("deleteComments");
    expect(t.state().comments).toEqual([]);
  });

  it("marks files viewed and clears the marks in the scope", async () => {
    const t = await shown();
    const scope = { kind: "uncommitted" };
    await t.ask("mark", { scope, files: [{ path: "a.ts", hash: "h-a.ts" }], listing: "l1" });
    await t.ask("clearMarks", { scope });
    expect(t.calls.filter((c) => c.method === "mark" || c.method === "clearMarks").map((c) => [c.method, ...c.args])).toEqual([
      ["mark", { kind: "uncommitted" }, [{ path: "a.ts", hash: "h-a.ts" }], "l1"],
      ["clearMarks", { kind: "uncommitted" }],
    ]);
  });

  it("keeps the toggles in the state and the layout DevHub-wide, and refuses what is not one", async () => {
    const t = await shown();
    await t.ask("set", { name: "list", value: "paths" });
    await t.ask("set", { name: "onlyUnviewed", value: true });
    await t.ask("set", { name: "sinceViewed", value: false });
    await t.ask("set", { name: "layout", value: "inline" });
    expect(t.state()).toMatchObject({ list: "paths", onlyUnviewed: true, sinceViewed: false });
    expect(t.layout()).toBe("inline");
    await expect(t.ask("set", { name: "list", value: "flat" })).rejects.toThrow("tree or paths");
    await expect(t.ask("set", { name: "color", value: 1 })).rejects.toThrow('no setting "color"');
  });

  it("takes a revision written, keeps it among the recent ones, follows it, and forgets it", async () => {
    const t = await shown();
    await t.ask("revision", { revision: " main... " });
    expect(t.state()).toMatchObject({ scope: { kind: "revision", revision: "main..." }, recent: ["main..."] });
    expect(t.calls.filter((c) => c.method === "follow").at(-1)?.args).toEqual([{ kind: "revision", revision: "main..." }]);
    await t.ask("scope", { kind: "branch" });
    expect(t.state().scope).toEqual({ kind: "branch" });
    await t.ask("forget", { revision: "main..." });
    expect(t.state().recent).toEqual([]);
    await expect(t.ask("scope", { kind: "worktree" })).rejects.toThrow("branch, uncommitted or revision");
  });

  it("refuses a revision the core does not know where it was written, the review as it was", async () => {
    const t = await shown();
    const before = t.state();
    await expect(t.ask("revision", { revision: "nowhere" })).rejects.toThrow(
      '「nowhere」とは比べられません: there is no branch, tag or commit "nowhere"',
    );
    expect(t.state()).toEqual(before);
    await expect(t.ask("revision", { revision: " " })).rejects.toThrow("ブランチ名かリビジョン");
  });

  it("has the branch's base found anew when the person reads the review again", async () => {
    const t = await shown();
    await t.ask("reread");
    expect(t.calls.filter((c) => c.method === "reread").map((c) => c.args)).toEqual([[t.state().scope]]);
  });

  it("tells a refusal of the core's, and ignores a change told for another scope", async () => {
    const t = await shown();
    t.review.changed({ workspace: "w1", scope: { kind: "uncommitted" }, error: "bad revision" });
    expect(t.last("files")).toEqual({ type: "files", scope: { kind: "uncommitted" }, files: null, error: "bad revision" });
    t.review.changed({ workspace: "w1", scope: { kind: "branch" }, files: filesOf(file("z.ts")) });
    expect(t.last("files")).toEqual({ type: "files", scope: { kind: "uncommitted" }, files: null, error: "bad revision" });
    await t.ask("reread");
    expect(t.last("files")).toMatchObject({ files: { files: [{ path: "a.ts" }] }, error: null });
  });

  it("tells what a request changed before it is answered", async () => {
    const t = await shown();
    for (const [op, args] of [
      ["set", { name: "list", value: "paths" }],
      ["comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: " a", body: "一", kind: "comment" }],
      ["submit", { summary: "" }],
      ["scope", { kind: "branch" }],
      ["reread", {}],
    ] as [string, Record<string, Json>][]) {
      const before = t.posts.length;
      await t.ask(op, args);
      const since = t.posts.slice(before).map((one) => one.type);
      expect([op, since.indexOf("response")]).toEqual([op, since.length - 1]);
      expect([op, since.length > 1]).toEqual([op, true]);
    }
  });

  it("does not hold a mark, a view or a base behind a message being sent", async () => {
    let arrive!: () => void;
    const t = await shown({ sending: new Promise((resolve) => (arrive = () => resolve())) });
    const asked = t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: " a", body: "?", kind: "question" });
    await t.ask("mark", { scope: { kind: "uncommitted" }, files: [] });
    await t.ask("chooseBase", { base: "develop" });
    expect(t.calls.at(-1)).toEqual({ method: "chooseBase", args: ["develop"] });
    expect(t.state().comments).toEqual([]);
    arrive();
    expect(await asked).toBe("Claude");
    expect(t.state().comments).toMatchObject([{ state: "sent" }]);
  });

  it("keeps what the frame is writing for a frame drawn anew, until it is let go", async () => {
    const t = await shown();
    const place = { kind: "lines", path: "a.ts", side: "new", start: 1, end: 1, ask: "comment" };
    await t.ask("draft", { draft: { place, text: "書き" } });
    await t.ask("draft", { draft: { place, text: "書きかけ" } });
    expect(((await t.ask("hello")) as unknown as Hello).snapshot.drafts).toEqual([{ place, text: "書きかけ" }]);
    await t.ask("draft", { draft: { place, text: "" } });
    expect(((await t.ask("hello")) as unknown as Hello).snapshot.drafts).toEqual([]);
  });

  it("opens the Editor at the line the frame names, and does not take that place back on the next show", async () => {
    const t = await shown();
    await t.ask("editor", { path: "src/a.ts", line: 7 });
    expect(t.opened).toEqual([{ file: "/work/src/a.ts", line: 7 }]);
    t.editor.at = { file: "/work/src/a.ts", line: 7 };
    const before = t.told("open").length;
    await t.review.show();
    expect(t.told("open")).toHaveLength(before);
  });

  it("shows the review of the Editor's file at its line when the cursor moved, and not again for the same place", async () => {
    const t = await shown();
    t.editor.at = { file: "/work/b.ts", line: 4 };
    await t.review.show();
    expect(t.last("open")).toEqual({ type: "open", path: "b.ts", line: 4 });
    await t.review.show();
    expect(t.told("open")).toHaveLength(1);
    await t.review.followEditor(true);
    expect(t.told("open")).toHaveLength(2);
  });

  it("says an unsaved buffer is not what the review reads, and a file outside the folder", async () => {
    const t = await shown();
    t.editor.at = { file: "/work/a.ts", line: 1 };
    t.editor.modified = true;
    await t.review.followEditor(true);
    expect(t.last("notice")).toEqual({ type: "notice", text: "エディタで未保存の変更があります。レビューはディスクの内容です。" });
    t.editor.at = { file: "/elsewhere/x.ts", line: 1 };
    await t.review.followEditor(true);
    expect(t.last("notice")).toEqual({ type: "notice", text: "/elsewhere/x.ts はこのワークスペースの外です。" });
  });

  it("tells the frame a file link's place, and the theme when it changes", async () => {
    const t = await shown();
    t.review.openAt("src/c.ts", 12);
    expect(t.last("open")).toEqual({ type: "open", path: "src/c.ts", line: 12 });
    await t.review.themeChanged();
    expect(t.last("theme")).toEqual({ type: "theme", theme: THEME });
  });

  it("answers an unknown request with its refusal, and logs a message that is not a request", async () => {
    const t = await shown();
    await expect(t.ask("nope")).rejects.toThrow('no request "nope"');
    t.send({ hello: 1 });
    expect(t.failures.at(-1)).toMatch(/not a request/u);
  });

  it("has the person pick an element in DevHub's browser, shows the page again, and answers null when none was picked", async () => {
    const t = await shown();
    expect(await t.ask("pickElement")).toEqual(ELEMENT);
    expect(t.pagesShown()).toBe(1);
    const none = await shown({ picked: "nothing" });
    expect(await none.ask("pickElement")).toBeNull();
    expect(none.pagesShown()).toBe(1);
    const refused = await shown({ picked: "refused" });
    await expect(refused.ask("pickElement")).rejects.toThrow("There is no web page in front to comment on.");
    expect(refused.pagesShown()).toBe(1);
  });

  it("keeps the element picked in the snapshot until its comment is written or dropped, for a frame drawn anew", async () => {
    const t = await shown();
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { picked: null } });
    await t.ask("pickElement");
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { picked: ELEMENT } });
    expect(await t.ask("hello")).toMatchObject({ snapshot: { picked: ELEMENT } });
    await t.ask("dropPicked");
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { picked: null } });
    await t.ask("pickElement");
    await t.ask("elementComment", { element: ELEMENT, body: "余白を詰めて" });
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { picked: null, elements: [{ body: "余白を詰めて" }] } });
    const none = await shown({ picked: "nothing" });
    await none.ask("pickElement");
    await none.settle();
    expect(none.last("snapshot")).toMatchObject({ snapshot: { picked: null } });
  });

  it("does not hold the review's changes while the person picks", async () => {
    const t = await shown();
    const picking = t.ask("pickElement");
    expect(await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "一", kind: "comment" })).toBeNull();
    expect(await picking).toEqual(ELEMENT);
  });

  it("adds a comment on an element to the review, pending, and sends it with the comments on lines as one message, marked as an element", async () => {
    const t = await shown();
    await t.ask("comment", { path: "a.ts", side: "new", start: 1, end: 1, quote: QUOTE[1], body: "一", kind: "comment" });
    expect(await t.ask("elementComment", { element: ELEMENT, body: "余白を詰めて" })).toBeNull();
    expect(t.sent).toEqual([]);
    expect(t.state().elements).toEqual([{ id: 2, element: ELEMENT, body: "余白を詰めて", state: "pending" }]);
    expect(t.state().nextId).toBe(3);
    await t.settle();
    expect(t.last("snapshot")).toMatchObject({ snapshot: { elements: [{ id: 2, state: "pending" }] } });
    expect(await t.ask("submit", { summary: "" })).toBe("Claude");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.text).toBe(
      [
        "R (/work, 2):",
        "- a.ts:1",
        "```diff",
        " a",
        "```",
        "一",
        "",
        '- ブラウザの要素: <button> "Save"',
        "  - ページ: https://app.example.test/settings (Settings)",
        '  - CSS セレクタ: `[data-testid="save"]`',
        "  - XPath: `/html/body/button`",
        "余白を詰めて",
      ].join("\n"),
    );
    expect(t.state().elements.map((c) => c.state)).toEqual(["sent"]);
    await expect(t.ask("submit", { summary: "" })).rejects.toThrow("送るコメントがありません");
  });

  it("sends a comment on an element at once in single mode, and refuses an empty one and what is not an element", async () => {
    const t = await shown({ state: { mode: "single" } });
    expect(await t.ask("elementComment", { element: ELEMENT, body: "ここ" })).toBe("Claude");
    expect(t.sent[0]!.text).toMatch(/^C \(\/work\):\n- ブラウザの要素: <button> "Save"\n {2}- ページ: https:\/\/app\.example\.test\/settings/u);
    expect(t.state().elements[0]).toMatchObject({ state: "sent" });
    await expect(t.ask("elementComment", { element: ELEMENT, body: " " })).rejects.toThrow("何も書かれていません");
    await expect(
      t.ask("elementComment", { element: { ...ELEMENT, selector: 3 }, body: "x" }),
    ).rejects.toThrow("element.selector must be a string");
    expect(t.state().elements).toHaveLength(1);
  });

  it("edits a pending comment on an element, refuses a sent one, and deletes them, alone or with every comment", async () => {
    const t = await shown({
      state: {
        nextId: 4,
        comments: [
          { id: 1, path: "a.ts", side: "new", start: 1, end: 1, quote: " a", body: "line", kind: "comment", state: "pending" },
        ],
        elements: [
          { id: 2, element: ELEMENT, body: "old", state: "pending" },
          { id: 3, element: ELEMENT, body: "done", state: "sent", sentAt: 5 },
        ],
      },
    });
    await t.ask("edit", { id: 2, body: "new" });
    expect(t.state().elements[0]!.body).toBe("new");
    await expect(t.ask("edit", { id: 3, body: "x" })).rejects.toThrow("送信済みのコメントは編集できません。");
    await t.ask("delete", { id: 3 });
    expect(t.state().elements.map((c) => c.id)).toEqual([2]);
    expect(t.state().comments.map((c) => c.id)).toEqual([1]);
    await t.ask("deleteComments");
    expect(t.state()).toMatchObject({ comments: [], elements: [] });
  });
});
