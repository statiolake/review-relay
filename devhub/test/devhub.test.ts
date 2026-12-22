// What DevHub hands over from its built-in レビュー tab (DevHub's
// `docs/review.md`, "From the Review tab"), and the task entry 差分を開く.
import type { ExtensionContext, Json } from "@devhub/api";
import { describe, expect, it } from "vitest";
import { CoreError } from "../src/machine/core.js";
import { IMPORT_KEY, importFromDevHub } from "../src/machine/devhubImport.js";
import type { ImportAnswer, Scope } from "../src/machine/protocol.js";
import { parseState } from "../src/machine/state.js";
import { activate } from "../src/ui/index.js";

const BLOB = "0123456789abcdef0123456789abcdef01234567";
const REF = "refs/devhub-review/0123456789abcdef0123456789abcdef";

function storage(initial: Record<string, Json> = {}) {
  const kept = new Map<string, Json>(Object.entries(initial));
  return {
    kept,
    get: <T extends Json>(key: string) => Promise.resolve(kept.get(key) as T | undefined),
    set: (key: string, value: Json | undefined) => {
      if (value === undefined) kept.delete(key);
      else kept.set(key, value);
      return Promise.resolve();
    },
  };
}

function log() {
  const lines: string[] = [];
  return { lines, info: (t: string) => lines.push(`info ${t}`), error: (t: string) => lines.push(`error ${t}`) };
}

describe("DevHub's converted state", () => {
  it("is a ReviewState as DevHub writes it from review.json", () => {
    // What DevHub's reviewMigration.ts writes for an entry with every field.
    const written = {
      version: 1,
      scope: { kind: "revision", revision: "main..." },
      recent: ["main...", "HEAD~2"],
      list: "paths",
      sinceViewed: false,
      onlyUnviewed: true,
      mode: "single",
      nextId: 4,
      comments: [
        {
          id: 3,
          path: "a.ts",
          side: "new",
          start: 2,
          end: 4,
          quote: "x",
          body: "直す",
          kind: "comment",
          state: "sent",
          sentAt: 1700000000000,
        },
      ],
    };
    // A review is of the branch, compared with a base the core keeps, or of
    // what is not committed; and it has no comments on elements: read as none.
    const { recent: _, ...kept } = written;
    expect(parseState(written)).toEqual({ ...kept, scope: { kind: "branch" }, elements: [] });
  });
});

describe("DevHub's viewed marks, imported once", () => {
  it("hands each diff to the core, logs what it skipped, and empties diffs", async () => {
    const kept = storage({
      [IMPORT_KEY]: {
        version: 1,
        ref: REF,
        diffs: [
          { scope: { kind: "branch" }, marks: { "a.ts": BLOB, "gone.ts": "-" } },
          { scope: { kind: "revision", revision: "main..." }, marks: { "b.ts": BLOB } },
        ],
      },
    });
    const asked: [Scope, Readonly<Record<string, string>>][] = [];
    const logged = log();
    const imported = await importFromDevHub({
      storage: kept,
      importMarks: (scope, marks): Promise<ImportAnswer> => {
        asked.push([scope, marks]);
        return Promise.resolve(
          scope.kind === "branch"
            ? { imported: 1, skipped: [{ path: "a.ts", error: "git has no blob" }] }
            : { imported: 1, skipped: [] },
        );
      },
      log: logged,
    });
    expect(imported).toBe(true);
    expect(asked).toEqual([
      [{ kind: "branch" }, { "a.ts": BLOB, "gone.ts": "-" }],
    ]);
    expect(kept.kept.get(IMPORT_KEY)).toEqual({ version: 1, ref: REF, diffs: [] });
    expect(logged.lines).toContain(
      `error DevHub's viewed marks of {"kind":"revision","revision":"main..."} are dropped, as no review is of a revision: {"b.ts":"${BLOB}"}`,
    );
    expect(logged.lines).toContain(
      `error DevHub's viewed mark of a.ts in {"kind":"branch"} is dropped: git has no blob`,
    );
  });

  it("drops a diff the core refuses, and keeps one it could not answer", async () => {
    const refused = { scope: { kind: "branch" }, marks: { "a.ts": BLOB } };
    const later = { scope: { kind: "uncommitted" }, marks: { "b.ts": BLOB } };
    const kept = storage({ [IMPORT_KEY]: { version: 1, ref: REF, diffs: [refused, later] } });
    const logged = log();
    await importFromDevHub({
      storage: kept,
      importMarks: (scope) =>
        Promise.reject(
          scope.kind === "branch"
            ? new CoreError(400, "there is no base")
            : new Error("the core exited"),
        ),
      log: logged,
    });
    expect(kept.kept.get(IMPORT_KEY)).toEqual({ version: 1, ref: REF, diffs: [later] });
    expect(logged.lines).toEqual([
      `error DevHub's viewed marks of {"kind":"branch"} are dropped, as the core refuses the diff (there is no base): {"a.ts":"${BLOB}"}`,
      `error DevHub's viewed marks of {"kind":"uncommitted"} are not imported yet (the core exited); tried again at the next start`,
    ]);
  });

  it("does nothing with no import, or one already taken", async () => {
    const cases: Record<string, Json>[] = [{}, { [IMPORT_KEY]: { version: 1, ref: REF, diffs: [] } }];
    for (const initial of cases) {
      const kept = storage(initial);
      let asked = false;
      const imported = await importFromDevHub({
        storage: kept,
        importMarks: () => {
          asked = true;
          return Promise.resolve({ imported: 0, skipped: [] });
        },
        log: log(),
      });
      expect([imported, asked]).toEqual([false, false]);
      expect(Object.fromEntries(kept.kept)).toEqual(initial);
    }
  });

  it("refuses an import that is not one, and keeps it", async () => {
    const kept = storage({ [IMPORT_KEY]: { version: 2 } });
    await expect(
      importFromDevHub({
        storage: kept,
        importMarks: () => Promise.resolve({ imported: 0, skipped: [] }),
        log: log(),
      }),
    ).rejects.toThrow(/devhub-import is not/u);
    expect(kept.kept.get(IMPORT_KEY)).toEqual({ version: 2 });
  });
});

describe("差分を開く (command.task)", () => {
  function ui() {
    const commands = new Map<string, (args: readonly string[], context?: unknown) => unknown>();
    const titles = new Map<string, string | undefined>();
    const shown: string[] = [];
    const ignore = () => undefined;
    const ctx = {
      handle: ignore,
      ui: { onDidChangeTheme: ignore },
      commands: {
        register: (
          id: string,
          run: (args: readonly string[], context?: unknown) => unknown,
          options?: { title?: string },
        ) => {
          commands.set(id, run);
          titles.set(id, options?.title);
        },
      },
      links: { handleFile: ignore },
      pages: {
        onOpen: ignore,
        show: (workspace: string) => {
          shown.push(workspace);
          return Promise.resolve();
        },
      },
    } as unknown as ExtensionContext;
    activate(ctx);
    return { commands, shown, titles };
  }

  it("says each command in one line, for the command line's completion and --help", () => {
    const { titles } = ui();
    expect([...titles.keys()].sort()).toEqual(["file", "open"]);
    for (const title of titles.values()) expect(title).toMatch(/^\S.*\S$/u);
  });

  it("shows the task's Workspace with the review page", async () => {
    const { commands, shown } = ui();
    await commands.get("open")?.([], { task: { id: 7, workspace: "w1", prs: [] } });
    expect(shown).toEqual(["w1"]);
  });

  it("refuses a task with no open Workspace", async () => {
    const { commands, shown } = ui();
    await expect(
      Promise.resolve(commands.get("open")?.([], { task: { id: 7, prs: [] } })),
    ).rejects.toThrow(/open Workspace/u);
    expect(shown).toEqual([]);
  });
});
