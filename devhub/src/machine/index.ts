/**
 * Review's `machine` part: runs where the Workspace's files are (this Mac,
 * or the SSH host), and answers the `ui` part with the core's facts
 * (`protocol.ts`): a scope's files, a file's view, the marks; it follows
 * the folder and `HEAD` while the page is shown, and keeps the front-end's
 * state in `workspace.storage`.
 */
import type { ExtensionContext, Json } from "@devhub/api";
import { watchFolder, watchGit } from "@devhub/api/std/watch";
import { Core, programOf } from "./core.js";
import { importFromDevHub } from "./devhubImport.js";
import { Follower } from "./follow.js";
import {
  MACHINE,
  UI,
  type Changed,
  type FilesAnswer,
  type ImportAnswer,
  type Located,
  type Mark,
  type Scope,
} from "./protocol.js";
import { parseScope, scopedPath } from "./scope.js";
import { readState, writeState } from "./state.js";

let running: { core: Core; follower: Follower } | undefined;

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`${what} must be a path`);
  return value;
}

function marks(value: unknown): Mark[] {
  if (!Array.isArray(value)) throw new Error("marks must be a list of { path, hash }");
  return value.map((item: unknown, index) => {
    const mark = item as { path?: unknown; hash?: unknown } | null;
    if (typeof mark?.path !== "string" || typeof mark.hash !== "string")
      throw new Error(`marks[${String(index)}] must be { path, hash }`);
    return { path: mark.path, hash: mark.hash };
  });
}

export function activate(ctx: ExtensionContext): void {
  const workspace = ctx.workspace;
  const folder = ctx.place.root;
  if (workspace === undefined || folder === undefined) {
    throw new Error("Review's machine part runs in a Workspace's place");
  }
  let follower!: Follower;
  const core = new Core({
    program: programOf(ctx.extension.directory, process.platform, process.arch),
    folder,
    onEvent: (name) => {
      // `state`: comments or marks changed elsewhere. `navigate` is an
      // agent showing a comment of the core's threads, which DevHub's
      // front-end does not draw (its comments are messages to the Agent).
      if (name === "state") void follower.noticed();
    },
    log: ctx.log,
  });

  const files = async (scope: Scope): Promise<FilesAnswer> =>
    (await core.request("GET", scopedPath("/v1/files", scope))) as FilesAnswer;

  let said: string | undefined;
  const tell = async (changed: Changed): Promise<void> => {
    const fingerprint = JSON.stringify(changed);
    if (fingerprint === said) return;
    said = fingerprint;
    try {
      await ctx.part("ui").call(UI.changed, changed as unknown as Json);
    } catch (error: unknown) {
      said = undefined;
      ctx.log.error(
        `the ui part was not told of a change: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  follower = new Follower({
    watch: async (onSettled) => {
      const { root } = await core.session();
      const watches = [await watchFolder(ctx, folder, onSettled)];
      try {
        watches.push(await watchGit(ctx, root, onSettled));
      } catch (error: unknown) {
        for (const watch of watches) watch.close();
        throw error;
      }
      return watches;
    },
    read: async (scope) => {
      const base = { workspace: workspace.info.id, scope };
      try {
        await tell({ ...base, files: await files(scope) });
      } catch (error: unknown) {
        await tell({
          ...base,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    log: ctx.log,
  });
  running = { core, follower };

  ctx.handle(MACHINE.session, async () => (await core.session()) as unknown as Json);
  ctx.handle(
    MACHINE.files,
    async (scope) => (await files(parseScope(scope))) as unknown as Json,
  );
  ctx.handle(MACHINE.reread, async (scope) => {
    const asked = parseScope(scope);
    const path = scopedPath("/v1/files", asked, { reread: "1" });
    said = undefined;
    // Not followed yet (the page's `follow` was refused while this part could
    // not run) or not any more (this part was started again since).
    if (follower.following === undefined) await follower.follow(asked);
    // Refused, the read that follows is too, and tells it.
    await follower.during(() => core.request("GET", path).catch(() => undefined));
  });
  const listed = (listing: Json | undefined): Record<string, string> =>
    typeof listing === "string" ? { listing } : {};
  ctx.handle(MACHINE.view, async (scope, path, full, listing) => {
    const query: Record<string, string> = { path: text(path, "path"), ...listed(listing) };
    if (full === true) query.full = "1";
    return (await core.request(
      "GET",
      scopedPath("/v1/view", parseScope(scope), query),
    )) as Json;
  });
  ctx.handle(MACHINE.mark, async (scope, list, listing) => {
    const path = scopedPath("/v1/reviewed", parseScope(scope), listed(listing));
    const files = marks(list);
    await follower.during(() => core.request("PUT", path, { files }));
  });
  ctx.handle(MACHINE.clearMarks, async (scope) => {
    const path = scopedPath("/v1/reviewed", parseScope(scope));
    await follower.during(() => core.request("DELETE", path));
  });
  ctx.handle(MACHINE.chooseBase, async (base) => {
    if (typeof base !== "string") throw new Error("the base must be a branch's name, or empty for the automatic one");
    await follower.during(() => core.request("PUT", "/v1/base", { base }));
  });
  ctx.handle(MACHINE.revisions, async (written) => {
    if (typeof written !== "string") throw new Error("what the revisions' names hold must be a text");
    const { revisions } = (await core.request("GET", `/v1/revisions?${new URLSearchParams({ q: written }).toString()}`)) as { revisions: Json };
    return revisions;
  });
  ctx.handle(MACHINE.locate, async (scope, listing, comments) => {
    const path = scopedPath("/v1/locate", parseScope(scope), listed(listing));
    const answer = (await core.request("POST", path, { comments })) as { comments: readonly (Located & { id: string })[] };
    return Object.fromEntries(answer.comments.map(({ id, ...lines }) => [id, lines])) as unknown as Json;
  });
  const importMarks = async (scope: Scope, given: Json): Promise<ImportAnswer> =>
    (await core.request("POST", scopedPath("/v1/reviewed/import", scope), {
      marks: given,
    })) as ImportAnswer;
  ctx.handle(MACHINE.importMarks, async (scope, given) => {
    const answer = await importMarks(parseScope(scope), given);
    await follower.changed();
    return answer as unknown as Json;
  });
  // DevHub's built-in tab's marks, once (`devhubImport.ts`).
  importFromDevHub({
    storage: workspace.storage,
    importMarks: (scope, given) => importMarks(scope, given as Json),
    log: ctx.log,
  }).then(
    async (imported) => {
      if (imported) await follower.changed();
    },
    (error: unknown) => {
      ctx.log.error(
        `DevHub's viewed marks were not imported: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  );
  ctx.handle(MACHINE.follow, async (scope) => {
    said = undefined;
    await follower.follow(parseScope(scope));
  });
  ctx.handle(MACHINE.unfollow, () => {
    follower.unfollow();
  });
  ctx.handle(MACHINE.stateGet, async () => (await readState(workspace.storage)) as unknown as Json);
  ctx.handle(
    MACHINE.stateSet,
    async (value, read) => (await writeState(workspace.storage, value, read)) as unknown as Json,
  );
}

export function deactivate(): void {
  running?.follower.unfollow();
  running?.core.close();
  running = undefined;
}
