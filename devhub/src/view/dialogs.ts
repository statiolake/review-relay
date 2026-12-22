/**
 * What the page asks before it does it, in DevHub's dialog. The one that
 * sends has to show what goes and take the overall comment, which a question
 * of DevHub's (`ctx.ui.ask`: words and answers) cannot; so every question of
 * the page's is this one dialog, and the extension needs no leave to ask
 * over DevHub.
 */
import { placed } from "../page/review.js";
import { elementSaid, linesSaid } from "./cards.js";
import { pendingCount, recipient } from "./comments.js";
import { busyWords, byId, draw, el, openMenu, pathOf } from "./dom.js";
import { COMMANDS, DONE, HELP, isDone, printed } from "./keys.js";
import { Refusal } from "./part.js";
import { change, review, said, say, state } from "./state.js";
import { summed, tellSummary } from "./writing.js";

const dialog = (): HTMLDialogElement => byId<HTMLDialogElement>("dialog");

let answered: ((value: string) => void) | null = null;
/** The dialog shown is the one that sends. */
let sending = false;
let refused: string | null = null;

function open(...children: readonly (HTMLElement | false)[]): Promise<string> {
  const box = dialog();
  if (box.open) box.close("");
  document.body.append(byId("agents"));
  box.replaceChildren(...children.filter((child) => child !== false));
  box.returnValue = "";
  box.showModal();
  return new Promise((resolve) => {
    answered = resolve;
  });
}

export function setUpDialog(): void {
  const box = dialog();
  box.addEventListener("close", () => {
    sending = false;
    document.body.append(byId("agents"));
    const resolve = answered;
    answered = null;
    resolve?.(box.returnValue);
  });
  // A press beside it puts it away, as Escape does.
  box.addEventListener("click", (event) => {
    if (event.target === box) box.close("");
  });
  box.addEventListener("keydown", (event) => {
    if (!isDone(event) || event.isComposing) return;
    event.preventDefault();
    box.querySelector<HTMLButtonElement>(".dh-answers > :last-child")?.click();
  });
}

const answers = (...buttons: readonly HTMLElement[]): HTMLElement => el("form", { method: "dialog", class: "dh-answers" }, ...buttons);

/** Asks before what cannot be taken back; the answer that does it is never the one Return gives. */
export async function confirm(question: string, consequence: string, does: string): Promise<boolean> {
  const answer = await open(
    el("h2", { class: "dh-dialog-title" }, question),
    el("p", { class: "dh-dialog-question" }, consequence),
    answers(
      el("button", { class: "dh-button", "data-kind": "destructive", value: "yes" }, does),
      el("button", { class: "dh-button", value: "", autofocus: true }, "やめる")));
  return answer === "yes";
}

/** Shows what goes to the Agent, and to which; sends it from there. */
export function openSend(): void {
  if (review.busy("submit")) return;
  refused = null;
  void open(
    el("h2", { class: "dh-dialog-title" }, "レビューを送信"),
    el("textarea", { class: "dh-field", id: "summary", "data-size": "panel", rows: 2, spellcheck: "false", placeholder: "全体へのコメント (なくてもよい)", "aria-label": "全体へのコメント" }),
    el("div", { id: "send-list" }),
    el("div", { id: "send-to" }),
    el("div", { id: "send-answers", class: "dh-answers" }));
  // Over a dialog only what is in it answers, the choice of the Agent too.
  dialog().append(byId("agents"));
  sending = true;
  const field = byId<HTMLTextAreaElement>("summary");
  field.value = state.summary;
  field.addEventListener("input", () => summed(field.value));
  drawDialog();
  field.focus();
  review.agents().catch(said);
}

/** Draws what may change in the dialog while it is open: what goes, the Agent, and how sending it is going. */
export function drawDialog(): void {
  if (!sending) return;
  const { comments, elements, located, snapshot } = review.shown;
  const lines = comments.filter((one) => one.state !== "sent").map((one) => placed(one, located));
  const others = elements.filter((one) => one.state !== "sent");
  const count = lines.length + others.length;
  const drafts = review.drafts.all.length;
  draw(byId("send-list"), JSON.stringify([lines, others, drafts]), () => [
    el("p", { class: "dh-caption" }, count === 0 ? "保留中のコメントはありません。全体へのコメントだけを送れます。" : `保留中のコメント ${String(count)} 件`),
    count > 0 && el("div", { class: "going", tabindex: 0, role: "group", "aria-label": "送るコメント" },
      ...lines.map((one) => el("div", { class: "dh-row", "data-lines": 2 }, el("span", { class: "dh-row-text" },
        el("span", { class: "dh-row-title" }, one.body.trim().split("\n")[0]!),
        el("span", { class: "dh-row-subtitle where" }, pathOf(one.path), ` ${linesSaid(one)}${one.outdated === true ? " · 行が変わりました" : ""}`)))),
      ...others.map((one) => el("div", { class: "dh-row", "data-lines": 2 }, el("span", { class: "dh-row-text" },
        el("span", { class: "dh-row-title" }, one.body.trim().split("\n")[0]!),
        el("span", { class: "dh-row-subtitle" }, elementSaid(one)))))),
    drafts > 0 && el("p", { class: "dh-field-note" }, `書きかけの下書き ${String(drafts)} 件は送らずに残ります。`),
  ]);
  const busy = review.busy("submit");
  draw(byId("send-to"), JSON.stringify([snapshot.agent, snapshot.agents, refused]), () => [
    recipient(),
    refused !== null && el("p", { class: "dh-field-note", "data-tone": "error", role: "alert" }, refused),
  ]);
  const nothing = pendingCount() === 0 && !busy && state.summary.trim() === "";
  draw(byId("send-answers"), JSON.stringify([busy, nothing, snapshot.agent === null, snapshot.agents.length]), () => [
    el("button", { class: "dh-button", type: "button", "data-do": "closeDialog" }, "閉じる"),
    el("button", {
      class: "dh-button", type: "button", "data-kind": "primary", "data-do": "send", "data-busy": busy, "aria-disabled": busy && "true",
      disabled: nothing || (snapshot.agent === null && snapshot.agents.length === 0), title: `送信 (${DONE})`,
    }, busyWords("送信")),
  ]);
}

export const closeDialog = (): void => dialog().close("");

/** Sends the review; refused, the dialog says why and everything is as it was. */
export async function send(): Promise<void> {
  if (review.busy("submit")) return;
  const { agent, agents } = review.shown.snapshot;
  if (agent === null && agents.length > 0) {
    // To whom is all that is missing: the press asks it.
    openMenu("agents");
    return;
  }
  tellSummary();
  const { summary } = state;
  try {
    refused = null;
    const to = await review.send(summary);
    if (to === null) return;
    change(() => {
      if (state.summary === summary) state.summary = "";
    });
    if (sending) closeDialog();
    say("info", `${to} にレビューを送りました。`);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (!sending) throw error;
    change(() => {
      refused = error.message;
    });
  }
}

export function openHelp(): void {
  void open(
    el("h2", { class: "dh-dialog-title" }, "キーの一覧"),
    el("div", { class: "help", tabindex: 0, role: "group", "aria-label": "キーの一覧" },
      ...HELP.map(({ title, commands }) => el("section", {}, el("h3", { class: "dh-caption" }, title), el("dl", {},
        ...commands.flatMap((id) => [
          el("dt", {}, ...COMMANDS[id].keys.flatMap((keys, index) => [
            index > 0 && el("span", { class: "dh-caption" }, " / "),
            ...printed(keys).map((key) => el("kbd", { class: "dh-keycap" }, key)),
          ])),
          el("dd", {}, COMMANDS[id].say),
        ]))))),
    answers(el("button", { class: "dh-button", value: "", autofocus: true }, "閉じる")));
  dialog().dataset.size = "wide";
  dialog().addEventListener("close", () => delete dialog().dataset.size, { once: true });
}
