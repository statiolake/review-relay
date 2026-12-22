/** The review's comments in one list: what is being written, those on elements of DevHub's browser, and those on lines by their file. */
import { placeKey } from "../page/drafts.js";
import { placed, type CommentShown, type ElementShown } from "../page/review.js";
import { action, composerOf, composerSig, elementSaid, linesSaid, stateMark, timeSaid } from "./cards.js";
import { byId, busyWords, draw, el, icon, pathOf } from "./dom.js";
import { keysOf, titled } from "./keys.js";
import { review, state } from "./state.js";

const inFilter = (one: { readonly state: string }): boolean =>
  state.filter === "all" || (one.state === "sent") === (state.filter === "sent");

/** The comments listed on lines, at the lines they are at now, by path and line: what the next and the previous step over. */
export function listedComments() {
  const { comments, located } = review.shown;
  return comments
    .filter(inFilter)
    .map((one) => placed(one, located))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start || a.id - b.id));
}

/** How many of the comments are to be sent. */
export function pendingCount(): number {
  const { comments, elements } = review.shown;
  return [...comments, ...elements].filter((one) => one.state === "pending").length;
}

/** The button that opens what sends the review; the page's one primary, once there is something to send and nothing is being written. */
export function sendButton(size?: "small"): HTMLElement {
  const count = pendingCount();
  const busy = review.busy("submit");
  const ready = (count > 0 || state.summary.trim() !== "") && state.composer === null;
  return el("button", {
    class: "dh-button", "data-kind": ready && "primary", "data-size": size, "data-do": "submit", "data-busy": busy, "aria-disabled": busy && "true",
    title: titled("submit", "まとめて Agent に送る"),
  }, busyWords(count > 0 ? `送信 (${String(count)})` : "送信"));
}

/** What the comments may be listed by, with how many each lists. */
export function filters(): readonly { readonly filter: typeof state.filter; readonly name: string; readonly count: number }[] {
  const all = [...review.shown.comments, ...review.shown.elements];
  const sent = all.filter((one) => one.state === "sent").length;
  return [
    { filter: "all", name: "すべて", count: all.length },
    { filter: "pending", name: "保留中", count: all.length - sent },
    { filter: "sent", name: "送信済み", count: sent },
  ];
}

export function drawComments(): void {
  const { shown } = review;
  const { snapshot, comments, elements } = shown;
  const all = [...comments, ...elements];
  const listing = filters().find((one) => one.filter === state.filter)!;

  draw(byId("comments-bar"), JSON.stringify([listing]), () => [
    el("button", { class: "dh-button", "data-kind": "quiet", popovertarget: "comments-filter", title: "一覧に出すコメントを選ぶ" },
      el("span", {}, listing.count > 0 ? `${listing.name} ` : listing.name, listing.count > 0 && el("span", { class: "dh-count" }, String(listing.count))), icon("chevron-down")),
    el("span", { class: "space" }),
    el("button", { class: "dh-icon-button", "data-do": "pickElement", title: "DevHub のブラウザの要素にコメント", "aria-label": "要素にコメント" }, icon("inspect")),
    el("button", { class: "dh-icon-button", popovertarget: "comments-more", title: "コメントのその他の操作", "aria-label": "コメントのその他の操作" }, icon("ellipsis")),
  ]);

  const { composer } = state;
  const element = composer?.kind === "element" || (composer?.kind === "edit" && elements.some((one) => one.id === composer.id)) ? composer : null;
  const drafts = state.filter === "sent" ? [] : review.drafts.all.filter(({ place }) => place.kind !== "edit" && (composer === null || placeKey(place) !== placeKey(composer)));
  const listed = listedComments();
  const others = elements.filter(inFilter);
  const summary = state.filter === "sent" ? "" : state.summary.trim();
  const edited = all.filter((one) => review.drafts.text({ kind: "edit", id: one.id }) !== "").map((one) => one.id);
  draw(byId("threads"), JSON.stringify([listed, others, drafts, summary, element && composerSig(element), edited, state.path, all.length, state.filter]), () => {
    const rows: (HTMLElement | false)[] = [];
    const head = (words: string | HTMLElement): void => {
      rows.push(el("div", { class: "group dh-caption" }, words));
    };
    if (element?.kind === "element") rows.push(el("div", { class: "dh-card" }, composerOf(element, `${elementSaid(element)} へのコメント`)));
    if (summary !== "") {
      head("全体へのコメント");
      rows.push(row({ do: "submit", arg: "", mark: icon("comment"), words: summary, sub: "送信のときに一緒に送ります" }));
    }
    if (drafts.length > 0) head("下書き");
    for (const { place, text } of drafts) {
      const where = place.kind === "lines" ? `${place.path.slice(place.path.lastIndexOf("/") + 1)} · ${linesSaid(place)}` : place.kind === "element" ? elementSaid(place) : "";
      rows.push(row({
        do: "resume", arg: placeKey(place), mark: icon("edit"), words: text, sub: where, title: place.kind === "lines" ? place.path : undefined,
        actions: [action("dropDraft", placeKey(place), "下書きを捨てる", "trash")],
      }));
    }
    if (others.length > 0) head("ブラウザの要素");
    for (const one of others) {
      if (element?.kind === "edit" && element.id === one.id) rows.push(el("div", { class: "dh-card" }, composerOf(element, `${elementSaid(one)} へのコメント`)));
      else rows.push(commentRow(one, elementSaid(one), edited, `${one.element.title}\n${one.element.url}\n${one.element.selector}`));
    }
    let path = "";
    for (const one of listed) {
      if (one.path !== path) head(pathOf((path = one.path)));
      rows.push(commentRow(one, `${linesSaid(one)}${one.outdated === true ? " · 行が変わりました" : ""}`, edited, one.path));
    }
    if (rows.length === 0) {
      rows.push(all.length > 0
        ? el("dh-empty", { heading: state.filter === "sent" ? "送信済みのコメントはありません" : "保留中のコメントはありません" })
        : el("dh-empty", { heading: "コメントはまだありません", message: `行番号を押すか、行で ${keysOf("comment")} を押すと書けます。` }));
    }
    return rows;
  });

  const { agents, agent } = snapshot;
  draw(byId("comments-foot"), JSON.stringify([agents, agent, sendButton().outerHTML, state.beside]), () => [
    recipient(),
    el("span", { class: "space" }),
    // Over the page, its own bar still has it.
    state.beside && sendButton(),
  ]);
}

/** Where a send goes: the Agent, pressed to go to it, and with more than one, a choice of them. */
export function recipient(): HTMLElement {
  const { agents, agent } = review.shown.snapshot;
  if (agent === null && agents.length === 0) return el("span", { class: "dh-caption" }, "送り先の Agent がいません。このワークスペースで Agent を起動してください。");
  return el("span", { class: "recipient" },
    agent !== null && el("button", { class: "dh-place-chip", "data-do": "openAgent", "data-arg": agent.id, disabled: agent.link === null, title: `送り先: ${agent.name}。押すとその Agent を開く` },
      icon("hubot", "dh-place-chip-glyph"), el("span", { class: "dh-place-chip-name" }, agent.name)),
    (agents.length > 1 || agent === null) && el("button", { class: "dh-button", "data-kind": "quiet", popovertarget: "agents" }, agent === null ? "送り先を選ぶ" : "変える", icon("chevron-down")));
}

function commentRow(one: CommentShown | ElementShown, where: string, edited: readonly number[], title: string): HTMLElement {
  const sub = [where, "kind" in one && one.kind === "question" && "質問", one.sentAt !== undefined && timeSaid(one.sentAt), edited.includes(one.id) && "編集の下書きあり"].filter(Boolean).join(" · ");
  return row({
    do: "goToComment", arg: String(one.id), mark: stateMark(one), words: one.body, sub, title,
    actions: one.arriving === true ? [] : [
      one.state === "pending" && action("editComment", one.id, "編集", "edit"),
      action("deleteComment", one.id, "削除", "trash"),
    ],
  });
}

function row(of: { do: string; arg: string; mark: HTMLElement; words: string; sub: string; title?: string | undefined; actions?: readonly (HTMLElement | false)[] }): HTMLElement {
  return el("div", { class: "dh-row comment", role: "option", tabindex: -1, "data-lines": 2, "data-do": of.do, "data-arg": of.arg, title: of.title },
    el("span", { class: "dh-row-glyph" }, of.mark),
    el("span", { class: "dh-row-text" },
      el("span", { class: "dh-row-title" }, of.words.trim().split("\n")[0]!),
      el("span", { class: "dh-row-subtitle" }, of.sub)),
    of.actions !== undefined && el("span", { class: "actions" }, ...of.actions));
}

