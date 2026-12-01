// The ui part's page against a fake page and a fake machine part: the cases
// of DevHub's `reviewTab.test.tsx`, ported to the page's actions, plus
// following, the scope and sending.
import type { ActionItem, Json, Page, PageNode, RevealTarget, ViewPos } from "@devhub/api";
import { describe, expect, it } from "vitest";
import type {
  Changed,
  FilesAnswer,
  ReviewFile,
  ReviewState,
  ViewAnswer,
} from "../src/machine/protocol.js";
import { render, VIEW_ACTIONS } from "../src/ui/render.js";
import { ReviewPage } from "../src/ui/review.js";
import { treeModel } from "@devhub/api/std/pages";

const TEXTS = {
  review_comment: "C ({ROOT}):\n{COMMENT}",
  review_submitted: "R ({ROOT}, {COUNT}):\n{SUMMARY}{COMMENTS}",
  review_question: "Q ({ROOT}):\n{COMMENT}",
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
};

function file(path: string, over: Partial<ReviewFile> = {}): ReviewFile {
  return { path, status: "M", hash: `h-${path}`, added: 1, deleted: 1, ...over };
}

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
  return { files, reviewed: {}, diff: { args: ["HEAD"], base: { name: "HEAD", commit: "abcdef0123" } } };
}

/** A page, a machine part and an Agent, all fakes, and what each was asked. */
async function shown(options: { files?: FilesAnswer; agent?: boolean; state?: Partial<ReviewState> } = {}) {
  const calls: { method: string; args: Json[] }[] = [];
  const sent: { agent: string; text: string }[] = [];
  const asked: string[] = [];
  const trees: (readonly PageNode[])[] = [];
  const revealed: (RevealTarget | undefined)[] = [];
  const badges: (number | string | undefined)[] = [];
  const failures: string[] = [];
  const opened: { file: string; line: number }[] = [];
  const editor: { at?: { file: string; line: number }; modified: boolean } = { modified: false };
  let state: ReviewState = { ...STATE, ...options.state };
  let files = options.files ?? filesOf(file("a.ts"));
  const handlers: Record<string, (...args: never[]) => void> = {};
  const page = {
    placement: "side",
    render: (regions: readonly PageNode[]) => trees.push(regions),
    onAction: (fn: never) => ((handlers.action = fn), { dispose() {} }),
    onDidShow: (fn: never) => ((handlers.show = fn), { dispose() {} }),
    onDidHide: (fn: never) => ((handlers.hide = fn), { dispose() {} }),
    onDidClose: () => ({ dispose() {} }),
    setBadge: (badge: number | string | undefined) => badges.push(badge),
    reveal: (target?: RevealTarget) => revealed.push(target),
    frame: () => {
      throw new Error("no frames");
    },
  } as unknown as Page;
  let review!: ReviewPage;
  const machine = async (method: string, ...args: Json[]): Promise<Json | undefined> => {
    calls.push({ method, args });
    switch (method) {
      case "state.get":
        return state as unknown as Json;
      case "state.set":
        state = args[0] as unknown as ReviewState;
        return state as unknown as Json;
      case "follow":
        // As the machine part does: the scope read now, and told.
        await review.changed({ workspace: "w1", scope: args[0], files } as unknown as Changed);
        return undefined;
      case "files":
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
      beside: async () => (options.agent === false ? undefined : { id: "a1", name: "Claude" }),
      send: async (agent, text) => {
        sent.push({ agent, text });
      },
      ask: async (question) => {
        asked.push(question);
        return "clear";
      },
      texts: () => TEXTS,
      active: async () =>
        editor.at === undefined ? undefined : { workspace: "w1", ...editor.at },
      modified: async () => editor.modified,
      openEditor: async (file, line) => {
        opened.push({ file, line });
      },
      log: { info: () => undefined, error: (text) => failures.push(text) },
    },
    "/work",
  );
  await review.show();
  const act = (name: string, item: ActionItem = {}) => review.act(name, item);
  const pos = (n: number, o?: number): ViewPos => ({
    line: n,
    column: 1,
    new: n,
    ...(o === undefined ? {} : { old: o }),
  });
  const tree = () => trees.at(-1)!;
  const node = (id: string): PageNode | undefined => {
    const all = (nodes: readonly PageNode[]): PageNode[] =>
      nodes.flatMap((one) => (one.type === "split" ? all(one.panes) : [one]));
    return all(tree()).find((one) => "id" in one && one.id === id);
  };
  return {
    act,
    pos,
    calls,
    sent,
    asked,
    tree,
    node,
    revealed,
    opened,
    editor,
    badges,
    failures,
    handlers,
    review,
    notices: () => {
      const one = node("notice");
      return one !== undefined && "text" in one ? one.text : "";
    },
    state: () => state,
    setFiles: (next: FilesAnswer) => {
      files = next;
    },
  };
}

function views(calls: readonly { method: string; args: Json[] }[]) {
  return calls.filter((c) => c.method === "view").map((c) => ({ path: c.args[1], full: c.args[2] }));
}

describe("the review page", () => {
  it("follows the scope while shown, draws the first file as an inline diff, and unfollows when hidden", async () => {
    const t = await shown();
    expect(t.calls.map((c) => c.method).slice(0, 3)).toEqual(["state.get", "follow", "view"]);
    const view = t.node("file");
    expect(view).toMatchObject({
      type: "diffView",
      layout: "inline",
      old: { text: "a\nb\nc\n" },
      new: { text: "a\nB\nc\n" },
      marks: [{ line: 2, side: "new", glyph: "•" }],
    });
    expect(t.badges.at(-1)).toBe(1);
    await t.review.hide();
    expect(t.calls.at(-1)?.method).toBe("unfollow");
  });

  it("adds a range comment to the review in review mode, pending and not sent", async () => {
    const t = await shown();
    await t.act("comment", { node: "file", view: { cursor: t.pos(2), range: { start: t.pos(1, 1), end: t.pos(2) } } });
    const composer = (t.node("file") as { composer?: { id: string; line: number; fromLine?: number } }).composer;
    expect(composer).toMatchObject({ line: 2, fromLine: 1 });
    await t.act("composerSubmit", { node: "file", field: { id: composer!.id, value: "直す" } });
    expect(t.failures).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(t.state().comments).toEqual([
      {
        id: 1,
        path: "a.ts",
        side: "new",
        start: 1,
        end: 2,
        quote: " a\n-b\n+B",
        body: "直す",
        kind: "comment",
        state: "pending",
      },
    ]);
    // Drawn as a thread under its last line, with edit and delete.
    expect((t.node("file") as unknown as { threads: unknown[] }).threads).toEqual([
      expect.objectContaining({ id: "comment-1", line: 2, fromLine: 1, side: "new" }),
    ]);
  });

  it("sends a single comment at once in single mode", async () => {
    const t = await shown({ state: { mode: "single" } });
    await t.act("comment", { node: "file", view: { cursor: t.pos(2) } });
    await t.act("composerSubmit", { node: "file", field: { id: "x", value: "x" } });
    expect(t.sent).toEqual([{ agent: "a1", text: "C (/work):\n- a.ts:2\n```diff\n+B\n```\nx" }]);
    expect(t.state().comments[0]).toMatchObject({ state: "sent" });
  });

  it("asks a question with ? at once, whatever the mode", async () => {
    const t = await shown();
    await t.act("question", { node: "file", view: { cursor: t.pos(2) } });
    await t.act("composerSubmit", { node: "file", field: { id: "x", value: "なぜ?" } });
    expect(t.sent[0]?.text).toBe("Q (/work):\n- a.ts:2\n```diff\n+B\n```\nなぜ?");
    expect(t.state().comments[0]).toMatchObject({ kind: "question", start: 2, end: 2, state: "sent" });
  });

  it("comments on a deleted line on the old side", async () => {
    const t = await shown();
    await t.act("comment", { node: "file", view: { cursor: { line: 2, column: 1, old: 2 } } });
    expect((t.node("file") as { composer?: unknown }).composer).toMatchObject({ side: "old", line: 2 });
  });

  it("refuses to send with no Agent beside it, and records nothing as sent", async () => {
    const t = await shown({ agent: false, state: { mode: "single" } });
    await t.act("comment", { node: "file", view: { cursor: t.pos(2) } });
    await t.act("composerSubmit", { node: "file", field: { id: "x", value: "x" } });
    expect(t.sent).toEqual([]);
    expect(t.state().comments).toEqual([]);
    expect(t.node("notice")).toMatchObject({ text: "送り先の Agent がいません" });
  });

  it("submits the pending comments as one message with the overall comment", async () => {
    const t = await shown();
    await t.act("comment", { node: "file", view: { cursor: t.pos(2) } });
    await t.act("composerSubmit", { node: "file", field: { id: "x", value: "one" } });
    await t.act("submit", { node: "bar" });
    expect(t.revealed.at(-1)).toEqual({ node: "submit", field: "summary" });
    await t.act("summary", { node: "submit", field: { id: "summary", value: "全体" } });
    await t.act("submitSend", { node: "submit" });
    expect(t.sent).toEqual([
      { agent: "a1", text: "R (/work, 1):\n全体\n\n- a.ts:2\n```diff\n+B\n```\none" },
    ]);
    expect(t.state().comments[0]?.state).toBe("sent");
    expect(t.node("submit")).toBeUndefined();
  });

  it("takes the person's actions one at a time, each on the state the last one left", async () => {
    const t = await shown();
    await t.act("comment", { node: "file", view: { cursor: t.pos(2) } });
    const done = [
      t.review.queue("list", { node: "bar" }),
      t.review.queue("toView", { node: "bar" }),
      t.review.queue("composerSubmit", { node: "file", field: { id: "x", value: "one" } }),
      t.review.queue("comment", { node: "file", view: { cursor: t.pos(1) } }),
      t.review.queue("composerSubmit", { node: "file", field: { id: "y", value: "two" } }),
    ];
    await Promise.all(done);
    expect(t.failures).toEqual([]);
    expect(t.state()).toMatchObject({ list: "paths", onlyUnviewed: true, nextId: 3 });
    expect(t.state().comments.map((one) => [one.id, one.body])).toEqual([
      [1, "one"],
      [2, "two"],
    ]);
  });

  it("edits and deletes a pending comment from its thread", async () => {
    const t = await shown();
    await t.act("comment", { node: "file", view: { cursor: t.pos(2) } });
    await t.act("composerSubmit", { node: "file", field: { id: "x", value: "one" } });
    await t.act("edit", { node: "file", row: "comment-1" });
    expect((t.node("file") as { composer?: unknown }).composer).toMatchObject({ value: "one" });
    await t.act("composerSubmit", { node: "file", field: { id: "x", value: "two" } });
    expect(t.state().comments).toEqual([expect.objectContaining({ id: 1, body: "two" })]);
    await t.act("delete", { node: "file", row: "comment-1" });
    expect(t.state().comments).toEqual([]);
  });

  describe("incremental review", () => {
    const THREE = filesOf(
      file("a.ts"),
      file("b.ts", { status: "A" }),
      file("c.ts", { viewed: "viewed" }),
    );

    it("marks the file viewed with Space, and viewed-and-next with x", async () => {
      const t = await shown({ files: THREE });
      await t.act("viewed", { node: "file", view: { cursor: t.pos(1) } });
      expect(t.calls.at(-1)).toEqual({
        method: "mark",
        args: [{ kind: "uncommitted" }, [{ path: "a.ts", hash: "h-a.ts" }]],
      });
      await t.act("viewedNext", { node: "file", view: { cursor: t.pos(1) } });
      expect(t.calls.filter((c) => c.method === "mark")).toHaveLength(2);
      // c.ts is viewed already: the next file to view is b.ts.
      expect(views(t.calls).at(-1)).toEqual({ path: "b.ts", full: true });
    });

    it("unmarks a viewed file, and marks a folder's files from the list", async () => {
      const t = await shown({ files: filesOf(file("d/a.ts"), file("d/b.ts", { viewed: "viewed" })) });
      await t.act("viewed", { node: "files", row: "d/b.ts" });
      expect(t.calls.at(-1)?.args[1]).toEqual([{ path: "d/b.ts", hash: "" }]);
      await t.act("viewed", { node: "files", row: "d/" });
      expect(t.calls.at(-1)?.args[1]).toEqual([
        { path: "d/a.ts", hash: "h-d/a.ts" },
        { path: "d/b.ts", hash: "h-d/b.ts" },
      ]);
    });

    it("opens a file changed since it was viewed with only those changes, s for all", async () => {
      const t = await shown({ files: filesOf(file("a.ts", { viewed: "changed" })) });
      expect(views(t.calls)).toEqual([{ path: "a.ts", full: false }]);
      expect(JSON.stringify(t.node("head"))).toContain("確認した時点からの差分");
      await t.act("since", { node: "file" });
      expect(t.state().sinceViewed).toBe(false);
      expect(views(t.calls).at(-1)).toEqual({ path: "a.ts", full: true });
    });

    it("toggles the list, the filter and asks before clearing every mark", async () => {
      const t = await shown({ files: THREE });
      expect(JSON.stringify(t.node("bar"))).toContain("確認済み 1/3");
      await t.act("list", { node: "bar" });
      expect(t.state().list).toBe("paths");
      await t.act("toView", { node: "bar" });
      expect(t.state().onlyUnviewed).toBe(true);
      expect((t.node("files") as unknown as { rows: { id: string }[] }).rows.map((r) => r.id)).toEqual([
        "a.ts",
        "b.ts",
      ]);
      await t.act("clear", { node: "bar" });
      expect(t.asked).toEqual(["この差分の確認済みの印をすべて消しますか。"]);
      expect(t.calls.at(-1)).toEqual({ method: "clearMarks", args: [{ kind: "uncommitted" }] });
    });

    it("goes to the next change and the next file", async () => {
      const t = await shown({ files: THREE });
      await t.act("nextChange", { node: "file", view: { cursor: t.pos(1, 1) } });
      expect(t.revealed.at(-1)).toEqual({ node: "file", line: 2, side: "old" });
      await t.act("nextFile", { node: "file", view: { cursor: t.pos(1, 1) } });
      expect(views(t.calls).at(-1)).toEqual({ path: "b.ts", full: true });
      await t.act("previousFile", { node: "file", view: { cursor: t.pos(1) } });
      expect(views(t.calls).at(-1)).toEqual({ path: "a.ts", full: true });
    });
  });

  describe("the scope", () => {
    it("takes a revision written, keeps it among the recent ones and follows it", async () => {
      const t = await shown();
      await t.act("scope", { node: "bar", field: { id: "scope", value: "revision" } });
      expect(t.revealed.at(-1)).toEqual({ node: "revision", field: "revision" });
      await t.act("revision", { node: "revision", field: { id: "revision", value: "main..." } });
      expect(t.state().scope).toEqual({ kind: "revision", revision: "main..." });
      expect(t.state().recent).toEqual(["main..."]);
      expect(t.calls.at(-2)).toMatchObject({ method: "follow", args: [{ kind: "revision", revision: "main..." }] });
      await t.act("forget", { node: "revision" });
      expect(t.state().recent).toEqual([]);
    });

    it("draws a refusal of the core's, and ignores a change told for another scope", async () => {
      const t = await shown();
      await t.review.changed({ workspace: "w1", scope: { kind: "uncommitted" }, error: "bad revision" });
      expect(t.node("error")).toMatchObject({ text: "bad revision", tone: "error" });
      await t.review.changed({ workspace: "w1", scope: { kind: "branch" }, files: filesOf() });
      expect(t.node("error")).toMatchObject({ text: "bad revision" });
    });

    it("draws nothing to review when the diff is empty", async () => {
      const t = await shown();
      t.setFiles(filesOf());
      await t.act("reread", { node: "bar" });
      expect(t.node("file")).toMatchObject({ type: "empty", message: "変更はありません。" });
    });
  });

  describe("navigation with the Editor", () => {
    it("e in the file opens the Editor at the cursor's line, on a deleted line the next one that exists", async () => {
      const t = await shown();
      await t.act("editor", { node: "file", view: { cursor: t.pos(2, 2) } });
      expect(t.opened).toEqual([{ file: "/work/a.ts", line: 2 }]);
      await t.act("editor", { node: "file", view: { cursor: { line: 2, column: 1, old: 2 } } });
      expect(t.opened.at(-1)).toEqual({ file: "/work/a.ts", line: 2 });
      expect(VIEW_ACTIONS).toContainEqual(expect.objectContaining({ name: "editor", key: "e", overrides: ["e"] }));
    });

    it("e on a file row opens the Editor at its first change", async () => {
      const t = await shown();
      await t.act("editor", { node: "files", row: "a.ts" });
      expect(t.opened).toEqual([{ file: "/work/a.ts", line: 2 }]);
    });

    it("shows the review of the Editor's file at its line when the cursor moved, and not again for the same place", async () => {
      const t = await shown();
      t.editor.at = { file: "/work/b.ts", line: 7 };
      await t.review.show();
      expect(t.revealed.at(-1)).toEqual({ node: "file", line: 7, side: "new" });
      const before = t.revealed.length;
      await t.review.show();
      expect(t.revealed.length).toBe(before);
      await t.review.followEditor(true);
      expect(t.revealed.length).toBe(before + 1);
    });

    it("keeps the review's place after e: the Editor's own cursor is not taken back", async () => {
      const t = await shown();
      await t.act("editor", { node: "file", view: { cursor: t.pos(2, 2) } });
      t.editor.at = { file: "/work/a.ts", line: 2 };
      const before = t.revealed.length;
      await t.review.show();
      expect(t.revealed.length).toBe(before);
    });

    it("says an unsaved buffer is not what the review reads, and a file outside the folder", async () => {
      const t = await shown();
      t.editor.at = { file: "/work/a.ts", line: 1 };
      t.editor.modified = true;
      await t.review.followEditor(true);
      expect(t.notices()).toContain("未保存");
      t.editor.at = { file: "/elsewhere/x.ts", line: 1 };
      await t.review.followEditor(true);
      expect(t.notices()).toContain("外です");
    });

    it("opens a file link in the review at its line", async () => {
      const t = await shown();
      await t.review.openAt("a.ts", 3);
      expect(t.revealed.at(-1)).toEqual({ node: "file", line: 3, side: "new" });
    });
  });

  it("draws a file with no change as a codeView with the same keys", () => {
    const regions = render({
      state: STATE,
      files: filesOf(),
      error: undefined,
      notice: undefined,
      list: treeModel({ id: "files" }),
      path: "z.ts",
      view: { path: "z.ts", changed: false, version: "1", lines: [{ k: " ", o: 1, n: 1, t: "z" }] },
      composing: undefined,
      submitting: undefined,
      agent: undefined,
      loading: false,
      pendingRevision: false,
    });
    const body = regions.at(-1) as unknown as { panes: { type: string; source?: unknown; actions?: unknown[] }[] };
    expect(body.panes[1]).toMatchObject({ type: "codeView", source: { text: "z\n" } });
    expect(body.panes[1]?.actions?.length).toBeGreaterThan(10);
  });
});
