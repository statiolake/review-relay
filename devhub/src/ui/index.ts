/**
 * Review's `ui` part: a Worker with no Node, one for every Workspace's
 * page. Each page is a web frame (`src/view/`) and a `ReviewPage` over
 * its Workspace's `machine` part (`part("machine", { workspace })`), which
 * tells it of changes with `review.changed` while the page is shown.
 */
import type { ExtensionContext, Json, PartModule } from "@devhub/api";
import { MACHINE, UI, type Changed } from "../machine/protocol.js";
import { AGENT_KEY, LAYOUT_KEY, PLACE_KEY, WRAP_KEY, WRITING_KEY, type Kept, type Layout, type Writing } from "./frame.js";
import type { Texts } from "./lines.js";
import { relativeTo, type EditorAt } from "./navigate.js";
import { ReviewPage } from "./review.js";

const part: PartModule = {
  activate(ctx: ExtensionContext) {
    const pages = new Map<string, ReviewPage>();
    ctx.handle(UI.changed, async (value) => {
      const changed = value as unknown as Changed;
      // A Workspace whose page is closed has nothing to draw it on.
      await pages.get(changed.workspace)?.changed(changed);
    });
    // The palette's "Review: Open Current File" (manifest `command.palette`): the
    // review of the Editor's current file at its cursor (`ui.active`).
    const openFile = async (): Promise<void> => {
      const active = await ctx.ui.active();
      if (active === undefined) {
        ctx.ui.notify("warning", "エディタで開いているファイルがありません。");
        return;
      }
      const review = pages.get(active.workspace.id);
      if (review === undefined) {
        ctx.ui.notify("warning", "このワークスペースのレビューのページが開いていません。");
        return;
      }
      await review.followEditor(true);
      review.reveal();
    };
    ctx.commands.register("file", openFile, {
      title: "Show the Editor's current file in the review, at its cursor",
    });
    // 差分を開く, a task entry (manifest `command.task`): the task's
    // Workspace shown with this page: its pane there, else a new pane
    // right of the focused one.
    ctx.commands.register(
      "open",
      async (_args, context) => {
        const workspace = context?.task.workspace;
        if (workspace === undefined)
          throw new Error("差分を開く runs on a task with an open Workspace");
        await ctx.pages.show(workspace);
      },
      { title: "Show a task's Workspace with its review" },
    );
    // A file link beside an Agent: in the review, at its line.
    ctx.links.handleFile(async (workspace, file, line) => {
      const review = pages.get(workspace.id);
      const path = relativeTo(workspace.folder, file);
      if (review === undefined || path === undefined) return false;
      review.openAt(path, line ?? 1);
      review.reveal();
      return true;
    });
    // `devhub:` links followed as DevHub's chips are (`links.open`): a
    // DevHub before it has none, and the Agent's pill is then not a link.
    const links = ctx.links as { readonly open?: (url: string) => Promise<void> };
    const openLink =
      typeof links.open === "function" ? (url: string) => links.open!(url) : undefined;
    const agents = ctx.agents as {
      readonly list?: (workspace: string) => Promise<readonly { id: string; name: string }[]>;
    };
    ctx.pages.onOpen((page, workspace) => {
      const kept = async <T extends Json>(key: string): Promise<T | undefined> =>
        (await ctx.workspaces.get(workspace.id)).storage.get<T>(key);
      const keep = async (key: string, value: unknown): Promise<void> =>
        (await ctx.workspaces.get(workspace.id)).storage.set(key, value as Json);
      const machine = ctx.part("machine", { workspace: workspace.id });
      const review = new ReviewPage(
        page,
        {
          machine: <T extends Json | void>(method: string, ...args: Json[]) =>
            machine.call<T>(method, ...args),
          beside: () => ctx.agents.beside(workspace.id),
          // A DevHub before `agents.list` (found by the call's presence, as
          // `links.open`): the Agent beside is the only one offered.
          agents: async () => {
            if (typeof agents.list === "function") return await agents.list(workspace.id);
            const beside = await ctx.agents.beside(workspace.id);
            return beside === undefined ? [] : [beside];
          },
          chosenAgent: async () => {
            const id = await kept<string>(AGENT_KEY);
            if (id !== undefined && typeof id !== "string")
              throw new Error(`the Agent chosen for the review is kept as ${JSON.stringify(id)}, not an id`);
            return id;
          },
          chooseAgent: (id) => keep(AGENT_KEY, id),
          writing: async () => (await kept<Json>(WRITING_KEY)) as unknown as Writing | undefined,
          setWriting: (writing) => keep(WRITING_KEY, writing),
          place: async () => (await kept<Json>(PLACE_KEY)) as unknown as Kept | undefined,
          setPlace: (place) => keep(PLACE_KEY, place),
          send: (agent, text) => ctx.agents.send(agent, text),
          layout: async () => {
            const kept = await ctx.storage.get<Layout>(LAYOUT_KEY);
            if (kept !== undefined && kept !== "inline" && kept !== "split")
              throw new Error(`the review's layout is kept as ${JSON.stringify(kept)}, not inline or split`);
            return kept ?? "split";
          },
          setLayout: (layout) => ctx.storage.set(LAYOUT_KEY, layout),
          wrap: async () => (await ctx.storage.get<boolean>(WRAP_KEY)) === true,
          setWrap: (wrap) => ctx.storage.set(WRAP_KEY, wrap),
          texts: (): Texts => ({
            review_comment: ctx.settings.get<string>("review_comment"),
            review_submitted: ctx.settings.get<string>("review_submitted"),
            review_question: ctx.settings.get<string>("review_question"),
          }),
          active: async (): Promise<EditorAt | undefined> => {
            const active = await ctx.ui.active();
            return active === undefined || active.workspace.id !== workspace.id
              ? undefined
              : {
                  workspace: workspace.id,
                  file: active.file,
                  line: active.selections[0]?.startLineNumber ?? 1,
                };
          },
          modified: async (file) =>
            (await (await ctx.workspaces.get(workspace.id)).editor.documents()).some(
              (one) => one.file === file && one.modified,
            ),
          openEditor: async (file, line) =>
            (await ctx.workspaces.get(workspace.id)).editor.open(file, {
              at: { lineNumber: line, column: 1 },
              reveal: true,
            }),
          openLink,
          pickElement: () => ctx.browser.pickElement(workspace.id),
          showPage: () => ctx.pages.show(workspace.id),
          notify: (level, text) => ctx.ui.notify(level, text),
          log: ctx.log,
        },
        workspace.folder,
      );
      pages.set(workspace.id, review);
      page.onDidClose(() => {
        // A page opened again since is not this one's to end.
        if (pages.get(workspace.id) !== review) return;
        pages.delete(workspace.id);
        machine.call(MACHINE.unfollow).catch((error: unknown) => {
          ctx.log.error(
            `the closed page's Workspace still follows: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      });
    });
  },
};

export const { activate } = part;
