// The machine part on a real git repository with the real core (this
// machine's build, `scripts/build-bins.sh host`) and `@devhub/api`'s real
// std/watch, through a context that does what DevHub's does for the
// members it uses: `handle`, `part("ui").call`, `workspace.storage`, `log`.
// DevHub's own hosts, its broker and the seat belt are DevHub's test of
// this part (`docs/editor-tasks.md`, RV1's As built).
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, Json } from "@devhub/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { activate, deactivate } from "../src/machine/index.js";
import type {
  Changed,
  FilesAnswer,
  ImportAnswer,
  ReviewState,
  Scope,
  ViewAnswer,
} from "../src/machine/protocol.js";
import { INITIAL_STATE, STATE_KEY } from "../src/machine/state.js";
import { STATE_CHANGED } from "../src/machine/protocol.js";

const REPOSITORY = join(import.meta.dirname, "..", "..");

let scratch: string;
beforeAll(() => {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  if (!existsSync(join(REPOSITORY, "bin", `${process.platform}-${arch}`, "review-relay"))) {
    execFileSync(join(REPOSITORY, "scripts", "build-bins.sh"), ["host"], {
      stdio: "inherit",
    });
  }
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "review-devhub-")));
  // The core keeps its sessions and reviews here, not in the person's.
  process.env.XDG_CONFIG_HOME = join(scratch, "config");
  process.env.HOME = join(scratch, "home");
  process.env.TMPDIR = join(scratch, "tmp");
  mkdirSync(process.env.TMPDIR, { recursive: true });
  mkdirSync(process.env.HOME, { recursive: true });
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
}

let repositories = 0;
/** A repository on `main` with one commit, and a branch `topic` checked out. */
function repository(): string {
  const folder = join(scratch, `repo${String(++repositories)}`);
  mkdirSync(join(folder, "src"), { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(folder, "src", "b.txt"), "b\nb\nb\nb\nb\n");
  git(folder, "add", ".");
  git(folder, "commit", "-q", "-m", "first");
  git(folder, "checkout", "-q", "-b", "topic");
  return folder;
}

interface Fake {
  call<T>(method: string, ...args: Json[]): Promise<T>;
  readonly told: Changed[];
  readonly stored: Map<string, Json>;
  readonly lines: string[];
}

let active = false;
afterEach(() => {
  if (active) deactivate();
  active = false;
});

function start(folder: string, workspace = "w1"): Fake {
  const handlers = new Map<string, (...args: Json[]) => unknown>();
  const told: Changed[] = [];
  const stored = new Map<string, Json>();
  const lines: string[] = [];
  const storage = {
    get: (key: string) => Promise.resolve(stored.get(key)),
    set: (key: string, value: Json | undefined) => {
      if (value === undefined) stored.delete(key);
      // What crosses the broker is JSON.
      else stored.set(key, JSON.parse(JSON.stringify(value)) as Json);
      return Promise.resolve();
    },
  };
  const ctx = {
    extension: { name: "review", version: "0.5.0", directory: REPOSITORY },
    place: { role: "machine", root: folder },
    workspace: { info: { id: workspace }, storage },
    handle: (method: string, fn: (...args: Json[]) => unknown) => {
      handlers.set(method, fn);
      return { dispose: () => handlers.delete(method) };
    },
    part: (role: string) => ({
      call: (method: string, arg: Json) => {
        expect([role, method]).toEqual(["ui", "review.changed"]);
        told.push(JSON.parse(JSON.stringify(arg)) as Changed);
        return Promise.resolve(null);
      },
    }),
    log: {
      info: (text: string) => lines.push(`info: ${text}`),
      error: (text: string) => lines.push(`error: ${text}`),
    },
  } as unknown as ExtensionContext;
  activate(ctx);
  active = true;
  return {
    told,
    stored,
    lines,
    call: async <T>(method: string, ...args: Json[]) => {
      const fn = handlers.get(method);
      if (fn === undefined) throw new Error(`no handler ${method}`);
      // As over the broker: what comes back is JSON.
      const answer = await fn(...(JSON.parse(JSON.stringify(args)) as Json[]));
      return (answer === undefined ? undefined : JSON.parse(JSON.stringify(answer))) as T;
    },
  };
}

const UNCOMMITTED: Scope = { kind: "uncommitted" };
const BRANCH: Scope = { kind: "branch" };

function paths(answer: FilesAnswer): string[] {
  return answer.files.map((file) => `${file.status} ${file.path}${file.viewed ? ` ${file.viewed}` : ""}`);
}

describe("the machine part", () => {
  it("asks the core for each scope's files, the right side always the work tree", async () => {
    const folder = repository();
    appendFileSync(join(folder, "a.txt"), "four\n");
    git(folder, "commit", "-qam", "four");
    appendFileSync(join(folder, "src", "b.txt"), "b2\n");
    git(folder, "mv", "src/b.txt", "src/c.txt");
    writeFileSync(join(folder, "new.txt"), "new\n");
    const part = start(folder);

    const session = await part.call<{ root: string; owner: boolean }>("session");
    expect(session).toEqual({ root: folder, owner: true });

    const branch = await part.call<FilesAnswer>("files", BRANCH);
    expect(branch.diff.base).toMatchObject({ name: "main", by: "nearest" });
    expect(branch.diff.args).toEqual(["--merge-base", "main"]);
    expect(paths(branch)).toEqual(["M a.txt", "A new.txt", "R src/c.txt"]);

    const uncommitted = await part.call<FilesAnswer>("files", UNCOMMITTED);
    expect(paths(uncommitted)).toEqual(["A new.txt", "R src/c.txt"]);
    expect(uncommitted.files.find((f) => f.path === "src/c.txt")?.oldPath).toBe("src/b.txt");
    expect(uncommitted.files.find((f) => f.path === "new.txt")?.untracked).toBe(true);

    await expect(part.call("files", { kind: "staged" })).rejects.toThrow(
      "scope.kind must be branch or uncommitted",
    );
  });

  it("draws a file's view, marks it, and finds it changed since and viewed again", async () => {
    const folder = repository();
    appendFileSync(join(folder, "a.txt"), "four\n");
    const part = start(folder);

    const view = await part.call<ViewAnswer>("view", UNCOMMITTED, "a.txt");
    expect(view.changed).toBe(true);
    expect(view.lines.at(-1)).toEqual({ k: "+", n: 4, t: "four" });
    const unchanged = await part.call<ViewAnswer>("view", UNCOMMITTED, "src/b.txt");
    expect(unchanged.changed).toBe(false);
    expect(unchanged.lines[0]).toEqual({ k: " ", o: 1, n: 1, t: "b" });

    const first = await part.call<FilesAnswer>("files", UNCOMMITTED);
    const file = first.files[0]!;
    await part.call("mark", UNCOMMITTED, [{ path: file.path, hash: file.hash }]);
    expect(paths(await part.call<FilesAnswer>("files", UNCOMMITTED))).toEqual([
      "M a.txt viewed",
    ]);
    // A mark of content that moved on is refused by the core.
    await expect(
      part.call("mark", UNCOMMITTED, [{ path: "a.txt", hash: "0".repeat(40) }]),
    ).rejects.toThrow();

    appendFileSync(join(folder, "a.txt"), "five\n");
    expect(paths(await part.call<FilesAnswer>("files", UNCOMMITTED))).toEqual([
      "M a.txt changed",
    ]);
    const since = await part.call<ViewAnswer>("view", UNCOMMITTED, "a.txt");
    expect(since.sinceReview).toBe(true);
    expect(since.lines.filter((l) => l.k === "+").map((l) => l.t)).toEqual(["five"]);
    const full = await part.call<ViewAnswer>("view", UNCOMMITTED, "a.txt", true);
    expect(full.sinceLines).toEqual([5]);

    // The content comes back: viewed again.
    writeFileSync(join(folder, "a.txt"), "one\ntwo\nthree\nfour\n");
    expect(paths(await part.call<FilesAnswer>("files", UNCOMMITTED))).toEqual([
      "M a.txt viewed",
    ]);
    // Each scope is its own diff: no mark in the branch's.
    expect(paths(await part.call<FilesAnswer>("files", BRANCH))).toEqual(["M a.txt"]);

    await part.call("clearMarks", UNCOMMITTED);
    expect(paths(await part.call<FilesAnswer>("files", UNCOMMITTED))).toEqual(["M a.txt"]);

    // Marks made elsewhere (RV4's conversion): a blob of the repository.
    const blob = git(folder, "hash-object", "-w", "a.txt").trim();
    const imported = await part.call<ImportAnswer>("importMarks", UNCOMMITTED, {
      "a.txt": blob,
    });
    expect(imported).toEqual({ imported: 1, skipped: [] });
    expect(paths(await part.call<FilesAnswer>("files", UNCOMMITTED))).toEqual([
      "M a.txt viewed",
    ]);
  });

  it("follows the folder and HEAD while shown, and tells the ui part what changed", async () => {
    const folder = repository();
    const part = start(folder, "w7");
    await part.call("follow", UNCOMMITTED);
    expect(part.told).toEqual([
      expect.objectContaining({ workspace: "w7", scope: UNCOMMITTED }),
    ]);
    expect(paths((part.told[0] as { files: FilesAnswer }).files)).toEqual([]);
    expect(part.lines).toContain("info: following with events");

    // A file written: the settled change is read again and told.
    writeFileSync(join(folder, "x.txt"), "x\n");
    await expect
      .poll(() => part.told.length, { timeout: 10_000 })
      .toBe(2);
    expect(paths((part.told[1] as { files: FilesAnswer }).files)).toEqual(["A x.txt"]);

    // A commit: only HEAD moves in the work tree's terms.
    git(folder, "add", "x.txt");
    git(folder, "commit", "-qm", "x");
    await expect
      .poll(() => part.told.length, { timeout: 10_000 })
      .toBe(3);
    expect(paths((part.told[2] as { files: FilesAnswer }).files)).toEqual([]);

    // Another scope followed: read and told at once.
    await part.call("follow", BRANCH);
    expect(part.told).toHaveLength(4);
    expect(paths((part.told[3] as { files: FilesAnswer }).files)).toEqual(["A x.txt"]);

    // A mark: told without waiting for a watch.
    const file = (part.told[3] as { files: FilesAnswer }).files.files[0]!;
    await part.call("mark", BRANCH, [{ path: file.path, hash: file.hash }]);
    expect(part.told).toHaveLength(5);
    expect(paths((part.told[4] as { files: FilesAnswer }).files)).toEqual([
      "A x.txt viewed",
    ]);

    // Hidden: nothing is followed or told.
    await part.call("unfollow");
    writeFileSync(join(folder, "y.txt"), "y\n");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(part.told).toHaveLength(5);
  });

  it("follows the scope it is asked to read again when it follows none", async () => {
    const folder = repository();
    const part = start(folder, "w7");
    await part.call("reread", UNCOMMITTED);
    expect(part.told).toEqual([
      expect.objectContaining({ workspace: "w7", scope: UNCOMMITTED }),
    ]);
    expect(part.lines).toContain("info: following with events");
    await part.call("unfollow");
  });

  it("follows a linked worktree's HEAD, and the refs in its common directory", async () => {
    const main = repository();
    const linked = join(scratch, `linked${String(repositories)}`);
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    const part = start(linked);
    expect(await part.call("session")).toEqual({ root: linked, owner: true });
    await part.call("follow", BRANCH);
    expect(part.told).toHaveLength(1);

    // Its own HEAD (in the main checkout's .git/worktrees/): a commit.
    writeFileSync(join(linked, "z.txt"), "z\n");
    git(linked, "add", "z.txt");
    await expect.poll(() => part.told.length, { timeout: 10_000 }).toBe(2);
    git(linked, "commit", "-qm", "z");
    await expect.poll(() => paths((part.told.at(-1) as { files: FilesAnswer }).files), { timeout: 10_000 }).toEqual(["A z.txt"]);
    // `main` moved from the main checkout, taking it in: a ref of the common directory.
    git(main, "update-ref", "refs/heads/main", "side");
    await expect
      .poll(() => paths((part.told.at(-1) as { files: FilesAnswer }).files), {
        timeout: 10_000,
      })
      .toEqual([]);
  });

  it("chooses the branch's base, reads it anew, and has a file of the listing drawn as listed", async () => {
    const folder = repository();
    git(folder, "branch", "older");
    writeFileSync(join(folder, "z.txt"), "z\n");
    git(folder, "add", "z.txt");
    git(folder, "commit", "-qm", "z");
    const part = start(folder);
    await part.call("follow", BRANCH);
    const told = () => (part.told.at(-1) as { files: FilesAnswer }).files;
    await part.call("chooseBase", "older");
    expect(told().diff.base).toMatchObject({ name: "older", by: "choice" });
    const { listing, files } = told();
    const view = await part.call<ViewAnswer>("view", BRANCH, files[0]!.path, true, listing);
    expect(view).toMatchObject({ changed: true, hash: files[0]!.hash });
    const count = part.told.length;
    await part.call("reread", BRANCH);
    expect(part.told).toHaveLength(count + 1);
    await part.call("chooseBase", "");
    expect(told().diff.base?.by).not.toBe("choice");
    await expect(part.call("chooseBase", "nowhere")).rejects.toThrow("「nowhere」というブランチ");
  });

  it("tells the ui part the core's refusal of a followed scope, a branch with no base to compare with", async () => {
    const folder = repository();
    git(folder, "checkout", "-q", "--orphan", "alone");
    git(folder, "branch", "-D", "main");
    const part = start(folder);
    await part.call("follow", BRANCH);
    expect(part.told).toMatchObject([{ workspace: "w1", scope: BRANCH, error: expect.any(String) as string }]);
  });

  it("lists what a base may be chosen from, compares a detached HEAD with it, and finds a comment's lines again", async () => {
    const folder = repository();
    git(folder, "tag", "v1");
    const part = start(folder);
    const names = async (q: string) => (await part.call<{ name: string }[]>("revisions", q)).map((one) => one.name);
    expect(await names("")).toEqual(expect.arrayContaining(["main", "v1"]));
    expect(await names("v1")).toEqual(["v1"]);
    git(folder, "checkout", "-q", "--detach");
    await part.call("chooseBase", "v1");
    writeFileSync(join(folder, "a.txt"), "zero\none\ntwo\n");
    const { listing } = await part.call<FilesAnswer>("files", BRANCH);
    const comment = { id: "7", path: "a.txt", side: "new", start: 1, end: 1, quote: " one" };
    expect(await part.call("locate", BRANCH, listing, [comment, { ...comment, id: "8", quote: " gone" }])).toMatchObject({
      7: { start: 2, end: 2 },
      8: { outdated: true },
    });
  });

  it("starts the core again after it ended, saying why it ended", async () => {
    const folder = repository();
    const part = start(folder);
    await part.call("session");
    const pid = Number(
      execFileSync("pgrep", ["-f", `attach --workspace ${folder}`], { encoding: "utf8" })
        .trim()
        .split("\n")[0],
    );
    process.kill(pid, "SIGKILL");
    await expect.poll(() => part.lines.join("\n")).toContain(
      "error: review-relay's core was killed by SIGKILL",
    );
    expect(paths(await part.call<FilesAnswer>("files", UNCOMMITTED))).toEqual([]);
  });

  it("keeps the front-end's state in workspace.storage, checked", async () => {
    const part = start(repository());
    expect(await part.call<ReviewState>("state.get")).toEqual(INITIAL_STATE);
    const state: ReviewState = {
      ...INITIAL_STATE,
      scope: { kind: "uncommitted" },
      list: "paths",
      nextId: 3,
      comments: [
        {
          id: 2,
          path: "a.txt",
          side: "new",
          start: 1,
          end: 2,
          quote: "one\ntwo",
          body: "why?",
          kind: "question",
          state: "pending",
        },
      ],
    };
    // Each write is over the state its writer read: none kept reads as the initial one.
    expect(await part.call("state.set", state as unknown as Json, INITIAL_STATE as unknown as Json)).toEqual(state);
    // Comments on elements are kept with the rest, one id count for both.
    const withElements: ReviewState = {
      ...state,
      nextId: 4,
      elements: [
        {
          id: 3,
          element: {
            url: "https://app.example.test/",
            title: "App",
            selector: "#save",
            xpath: "/html/body/button",
            tag: "button",
            text: "Save",
            box: { x: 1, y: 2, width: 3, height: 4 },
          },
          body: "here",
          state: "sent",
          sentAt: 9,
        },
      ],
    };
    expect(await part.call("state.set", withElements as unknown as Json, state as unknown as Json)).toEqual(
      withElements,
    );
    // Over a state its writer did not read (changed elsewhere since), nothing is written.
    await expect(
      part.call("state.set", INITIAL_STATE as unknown as Json, state as unknown as Json),
    ).rejects.toThrow(STATE_CHANGED);
    expect(part.stored.get(STATE_KEY)).toEqual(withElements);
    await expect(
      part.call("state.set", { ...withElements, nextId: 3 } as unknown as Json, withElements as unknown as Json),
    ).rejects.toThrow("the review's state: nextId must be above every comment's id (3)");
    await expect(
      part.call("state.set", {
        ...withElements,
        elements: [{ ...withElements.elements[0], id: 2 }],
      } as unknown as Json, withElements as unknown as Json),
    ).rejects.toThrow("the review's state: comments' id 2 must be used once");
    await expect(
      part.call("state.set", {
        ...withElements,
        elements: [{ ...withElements.elements[0], element: { tag: "button" } }],
      } as unknown as Json, withElements as unknown as Json),
    ).rejects.toThrow("the review's state: elements[0].element.box must be an object");
    // A state kept before comments on elements were has none.
    const { elements: _none, ...before } = state;
    expect(await part.call("state.set", before as unknown as Json, withElements as unknown as Json)).toEqual(state);
    expect(part.stored.get(STATE_KEY)).toEqual(state);
    expect(await part.call<ReviewState>("state.get")).toEqual(state);

    await expect(
      part.call("state.set", { ...state, nextId: 2 } as unknown as Json, state as unknown as Json),
    ).rejects.toThrow("the review's state: nextId must be above every comment's id (2)");
    // What was kept and is not a state is said, not taken for none.
    part.stored.set(STATE_KEY, { version: 1, list: "tree" });
    await expect(part.call("state.get")).rejects.toThrow(
      "the review's state: comments must be a list",
    );
    // ... and never written over.
    await expect(
      part.call("state.set", state as unknown as Json, INITIAL_STATE as unknown as Json),
    ).rejects.toThrow("the review's state: comments must be a list");
    expect(part.stored.get(STATE_KEY)).toEqual({ version: 1, list: "tree" });
  });
});
