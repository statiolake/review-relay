/**
 * Review's `ui` part: a Worker with no Node, one for every Workspace's
 * page. Each page is a `ReviewPage` over its Workspace's `machine` part
 * (`part("machine", { workspace })`), which tells it of changes with
 * `review.changed` while the page is shown.
 */
import type { ExtensionContext, Json, PartModule } from "@devhub/api";
import { MACHINE, UI, type Changed } from "../machine/protocol.js";
import type { Texts } from "./lines.js";
import { ReviewPage } from "./review.js";

const part: PartModule = {
  activate(ctx: ExtensionContext) {
    const pages = new Map<string, ReviewPage>();
    ctx.handle(UI.changed, async (value) => {
      const changed = value as unknown as Changed;
      // A Workspace whose page is closed has nothing to draw it on.
      await pages.get(changed.workspace)?.changed(changed);
    });
    ctx.pages.onOpen((page, workspace) => {
      const machine = ctx.part("machine", { workspace: workspace.id });
      const review = new ReviewPage(
        page,
        {
          machine: <T extends Json | void>(method: string, ...args: Json[]) =>
            machine.call<T>(method, ...args),
          beside: () => ctx.agents.beside(workspace.id),
          send: (agent, text) => ctx.agents.send(agent, text),
          ask: (question, answers) => ctx.ui.ask(question, answers),
          texts: (): Texts => ({
            review_comment: ctx.settings.get<string>("review_comment"),
            review_submitted: ctx.settings.get<string>("review_submitted"),
            review_question: ctx.settings.get<string>("review_question"),
          }),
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
