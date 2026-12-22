// The page's model (`src/page/`): what is shown between a press and the
// part's answer, the views kept, the words being written, and the list.
import type { Json } from "@devhub/api";
import { describe, expect, it } from "vitest";
import type { FilesAnswer, ReviewFile } from "../src/machine/protocol.js";
import { baseSaid, operationSaid } from "../src/page/base.js";
import { Review } from "../src/page/review.js";
import { ordered, rowsOf } from "../src/page/tree.js";
import type { Hello, Place } from "../src/ui/frame.js";

const file = (path: string, over: Partial<ReviewFile> = {}): ReviewFile => ({ path, status: "M", hash: `h-${path}`, ...over });

function answer(listing: string, ...files: ReviewFile[]): FilesAnswer {
  return { files, reviewed: {}, operation: "", listing, diff: { args: ["main"], base: { name: "main", commit: "c1", by: "nearest" } } };
}

const PLACE: Place = { kind: "lines", path: "a.ts", side: "new", start: 1, end: 1, ask: "comment" };

function started(files = answer("l1", file("a.ts"), file("b.ts"))) {
  const asked: { op: string; args: Record<string, Json>; resolve: (value: Json) => void; reject: (error: Error) => void }[] = [];
  const review = new Review(
    (op, args = {}) => new Promise((resolve, reject) => asked.push({ op, args: { ...args }, resolve, reject })),
    () => undefined,
    (error) => {
      throw error;
    },
  );
  const hello = {
    snapshot: {
      root: "/work", scope: { kind: "branch" }, list: "tree", sinceViewed: true, onlyUnviewed: false, mode: "review",
      comments: [], elements: [], picked: null, layout: "split", wrap: false, agents: [], agent: null,
    },
    files,
    error: null,
    located: {},
    writing: { drafts: [], summary: "" },
    place: null,
  } as unknown as Hello;
  review.hello(hello);
  return { review, asked, last: () => asked.at(-1)!, snapshot: hello.snapshot };
}

const view = (path: string, hash = `h-${path}`) => ({ path, hash, changed: true, version: "1", lines: [{ k: "+", n: 1, t: "x" }] }) as unknown as Json;

describe("the review between a press and its answer", () => {
  it("shows a mark at once, two at a time each until its own answer, and takes a refused one back", async () => {
    const { review, asked } = started();
    const viewed = () => review.shown.files.map((one) => one.viewed);
    const a = review.mark(["a.ts"], true);
    const b = review.mark(["b.ts"], true);
    expect(viewed()).toEqual(["viewed", "viewed"]);
    expect(asked[0]!.args).toMatchObject({ files: [{ path: "a.ts", hash: "h-a.ts" }], listing: "l1", scope: { kind: "branch" } });
    asked[1]!.reject(new Error("moved on"));
    await expect(b).rejects.toThrow("moved on");
    expect(viewed()).toEqual(["viewed", undefined]);
    review.files({ scope: { kind: "branch" }, files: answer("l1", file("a.ts", { viewed: "viewed" }), file("b.ts")), error: null, located: {} });
    asked[0]!.resolve(null);
    await a;
    expect(viewed()).toEqual(["viewed", undefined]);
  });

  it("shows a scope read before as it was, until it is read again", async () => {
    const { review, last } = started();
    const other = review.scope({ kind: "uncommitted" });
    expect(review.shown).toMatchObject({ unread: true, files: [], snapshot: { scope: { kind: "uncommitted" } } });
    review.files({ scope: { kind: "uncommitted" }, files: answer("l2", file("b.ts")), error: null, located: {} });
    expect(review.shown).toMatchObject({ unread: false, files: [{ path: "b.ts" }] });
    last().reject(new Error("no"));
    await expect(other).rejects.toThrow();
    expect(review.shown.files.map((one) => one.path)).toEqual(["a.ts", "b.ts"]);
    void review.scope({ kind: "uncommitted" });
    expect(review.shown).toMatchObject({ unread: false, files: [{ path: "b.ts" }] });
  });

  it("shows a comment once when the part tells it before it answers, and as sent from then on", async () => {
    const { review, asked, last, snapshot } = started();
    const read = review.readView("a.ts");
    last().resolve(view("a.ts"));
    review.drafts.write(PLACE, "一");
    const added = review.submit(PLACE, await read);
    const comment = { id: 1, path: "a.ts", side: "new", start: 1, end: 1, quote: "+x", body: "一", kind: "comment", state: "pending" } as const;
    review.snapshot({ ...snapshot, comments: [comment] });
    expect(review.shown.comments).toEqual([comment]);
    last().resolve(null);
    await added;
    const sent = review.send("");
    review.snapshot({ ...snapshot, comments: [{ ...comment, state: "sent", sentAt: 1 }] });
    expect(review.shown.comments).toMatchObject([{ id: 1, state: "sent" }]);
    asked.at(-1)!.resolve("Claude");
    expect(await sent).toBe("Claude");
  });

  it("never shows as sent what the Agent has not got", async () => {
    const { review, asked, snapshot } = started();
    review.snapshot({ ...snapshot, comments: [{ id: 1, path: "a.ts", side: "new", start: 1, end: 1, quote: "+x", body: "一", kind: "comment", state: "pending" }] });
    const sent = review.send("");
    expect(await review.send("")).toBeNull();
    expect(asked).toHaveLength(1);
    expect(review.shown.comments[0]!.state).toBe("sending");
    asked[0]!.reject(new Error("no Agent"));
    await expect(sent).rejects.toThrow("no Agent");
    expect(review.shown.comments[0]!.state).toBe("pending");
  });
});

describe("the words being written", () => {
  it("leave their place once, and come back before what was written there since when they are refused", async () => {
    const { review, last } = started();
    const read = review.readView("a.ts");
    last().resolve(view("a.ts"));
    review.drafts.write(PLACE, "一");
    const added = review.submit(PLACE, await read);
    expect(last()).toMatchObject({ op: "comment", args: { body: "一", quote: "+x", start: 1, end: 1 } });
    expect(review.shown.comments).toMatchObject([{ body: "一", state: "pending", arriving: true }]);
    expect(await review.submit(PLACE, await read)).toBeNull();
    review.drafts.write(PLACE, "二");
    last().reject(new Error("no"));
    await expect(added).rejects.toThrow("no");
    expect(review.drafts.text(PLACE)).toBe("一\n\n二");
    expect(review.shown.comments).toEqual([]);
  });
});

describe("a file's view", () => {
  it("is read once while the file is what it was, and again when it changed, was marked, or its base moved", async () => {
    const { review, asked, last } = started();
    const read = async (path: string, hash?: string) => {
      const reading = review.readView(path);
      last().resolve(view(path, hash));
      return reading;
    };
    await read("a.ts");
    expect(review.view("a.ts")).toBeDefined();
    await review.readView("a.ts");
    expect(asked).toHaveLength(1);
    const files = (listing: string, one: ReviewFile, commit = "c1") => {
      const told = answer(listing, one);
      review.files({ scope: { kind: "branch" }, files: { ...told, diff: { ...told.diff, base: { ...told.diff.base!, commit } } }, error: null, located: {} });
    };
    files("l2", file("a.ts", { hash: "h2" }));
    expect(review.view("a.ts")).toBeUndefined();
    // Changed again while it was read: shown, not kept as what was listed.
    await read("a.ts", "h3");
    expect(review.view("a.ts")).toBeUndefined();
    files("l1", file("a.ts"));
    expect(review.view("a.ts")).toBeDefined();
    files("l3", file("a.ts", { viewed: "changed" }));
    expect(review.view("a.ts")).toBeUndefined();
    files("l4", file("a.ts"), "c2");
    expect(review.view("a.ts")).toBeUndefined();
  });
});

describe("the list", () => {
  const files = [file("z.ts"), file("src/deep/one/b.ts", { viewed: "viewed" }), file("src/deep/one/a.ts"), file("src/c.ts")];
  it("is a tree of folders, a chain of them as one, or paths; next and previous go into closed folders", () => {
    const tree = { list: "tree", onlyUnviewed: false } as const;
    expect(rowsOf(files, tree).map((row) => `${"  ".repeat(row.depth)}${row.name}`)).toEqual(["src", "  deep/one", "    b.ts", "    a.ts", "  c.ts", "z.ts"]);
    expect(rowsOf(files, tree, new Set(["src/deep/one"]))[1]).toMatchObject({ open: false, files: 2, viewed: 1 });
    expect(ordered(files, { ...tree, onlyUnviewed: true }).map((one) => one.path)).toEqual(["src/deep/one/a.ts", "src/c.ts", "z.ts"]);
    expect(rowsOf(files, { list: "paths", onlyUnviewed: false }).map((row) => row.path)).toEqual([...files.map((one) => one.path)].sort());
  });
});

describe("the base said", () => {
  it("has the automatic one to go back to, and names the one chosen from the press on", () => {
    const { diff } = answer("l");
    const chosen = { ...diff, base: { ...diff.base!, name: "develop", by: "choice" as const, others: [{ name: "origin/main", by: "nearest" as const, commits: 1, automatic: true }] } };
    expect(baseSaid(chosen, null)).toMatchObject({ name: "develop", others: [{ name: "origin/main", why: "分かれた元 (自動) · 1 コミット", choose: "" }] });
    expect(baseSaid(chosen, "")).toMatchObject({ name: "origin/main", others: [] });
    expect(baseSaid(null, null)).toBeNull();
  });
  it("says what git has not finished", () => {
    expect(operationSaid("", 0)).toBeNull();
    expect(operationSaid("merge", 2)).toBe("マージの途中です。競合が残っているファイル: 2 件");
  });
});
