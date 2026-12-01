/**
 * The review page's tree (`devhub.d.ts`'s `PageNode`s) from what it shows:
 * the toolbar, the revision field, the overall comment while submitting,
 * the file list, and the file as a `diffView` (a `codeView` for a file with
 * no change) with its comments and the composer.
 */
import type { Action, FormField, PageNode, Thread, ToolbarItem, ViewMark } from "@devhub/api";
import type { Comment } from "../machine/protocol.js";
import { rangeLabel, sides, toView } from "./lines.js";
import type { Shown } from "./review.js";

export const LIST_NODE = "files";
export const FILE_NODE = "file";

/**
 * The keys in the file: `editor-extensions.md` decision 12's map over
 * read-only Vim.
 */
export const VIEW_ACTIONS: readonly Action[] = [
  { name: "editor", label: "エディタで開く", key: "e", overrides: ["e"] },
  { name: "comment", label: "コメント", key: "c" },
  { name: "question", label: "質問", key: "?", overrides: ["?"] },
  { name: "viewed", label: "確認済み", key: "<Space>", overrides: ["<Space>"] },
  { name: "viewedNext", label: "確認して次へ", key: "x" },
  { name: "nextChange", label: "次の変更", key: "]c" },
  { name: "previousChange", label: "前の変更", key: "[c" },
  { name: "nextFile", label: "次のファイル", key: "]f" },
  { name: "previousFile", label: "前のファイル", key: "[f" },
  { name: "since", label: "確認後の変更だけ / すべての変更", key: "s" },
  { name: "toView", label: "未確認のみ / すべて", key: "u" },
  { name: "clear", label: "確認済みを消去", key: "X" },
  { name: "reread", label: "再読込", key: "r" },
  { name: "submit", label: "レビューを送信", key: "S" },
];

function toolbar(shown: Shown): PageNode {
  const { state, files } = shown;
  const all = files?.files ?? [];
  const viewed = all.filter((file) => !toView(file)).length;
  const pending = state.comments.filter((one) => one.state === "pending").length;
  const items: ToolbarItem[] = [
    {
      kind: "select",
      id: "scope",
      label: "差分の基準",
      value: shown.pendingRevision ? "revision" : state.scope.kind,
      options: [
        { value: "branch", label: "ブランチ" },
        { value: "uncommitted", label: "未コミット" },
        { value: "revision", label: "指定" },
      ],
    },
  ];
  const base = files?.diff.base;
  if (base != null) {
    items.push({ kind: "text", text: `基準 ${base.name} (${base.commit.slice(0, 7)})` });
  }
  items.push(
    { kind: "text", text: `確認済み ${String(viewed)}/${String(all.length)}` },
    {
      kind: "button",
      action: "list",
      label: state.list === "tree" ? "一覧で表示" : "ツリーで表示",
      key: "t",
    },
    {
      kind: "button",
      action: "toView",
      label: state.onlyUnviewed ? "すべて表示" : "未確認のみ",
      key: "u",
    },
    {
      kind: "button",
      action: "since",
      label: state.sinceViewed ? "すべての変更" : "確認後の変更だけ",
      key: "s",
    },
    {
      kind: "button",
      action: "clear",
      label: "確認済みを消去",
      key: "X",
      ...(viewed === 0 ? { disabled: "確認済みのファイルはありません" } : {}),
    },
    {
      kind: "select",
      id: "mode",
      label: "コメントの送り方",
      value: state.mode,
      options: [
        { value: "review", label: "レビューにまとめる" },
        { value: "single", label: "単発で送る" },
      ],
    },
    {
      kind: "button",
      action: "submit",
      label: pending === 0 ? "レビューを送信" : `レビューを送信 (${String(pending)})`,
      key: "S",
    },
    { kind: "button", action: "reread", label: "再読込", key: "r" },
  );
  return { type: "toolbar", id: "bar", items };
}

function revisionForm(shown: Shown): PageNode {
  const { state } = shown;
  const current = state.scope.kind === "revision" ? state.scope.revision : "";
  const fields: FormField[] = [
    {
      kind: "text",
      id: "revision",
      label: "リビジョン",
      value: current,
      placeholder: "X (X から作業ツリー) か X... (X と HEAD のマージベースから)",
    },
  ];
  if (state.recent.length > 0) {
    fields.push({
      kind: "select",
      id: "recent",
      label: "最近のリビジョン",
      value: state.recent.includes(current) ? current : state.recent[0]!,
      options: state.recent.map((one) => ({ value: one, label: one })),
    });
  }
  if (current !== "" && state.recent.includes(current)) {
    fields.push({ kind: "button", action: "forget", label: "履歴から消す" });
  }
  return { type: "form", id: "revision", change: "revision", fields };
}

function submitRegions(shown: Shown, summary: string): PageNode[] {
  const pending = shown.state.comments.filter((one) => one.state === "pending");
  const to =
    shown.agent === undefined ? "送り先の Agent がいません" : `送り先: ${shown.agent.name}`;
  const list = pending.map((one) => `- ${rangeLabel(one)}: ${one.body.trim()}`).join("\n");
  return [
    {
      type: "markdown",
      id: "submitting",
      text: `**レビューを送信** — 保留中のコメント ${String(pending.length)} 件・${to}${
        list === "" ? "" : `\n\n${list}`
      }`,
    },
    {
      type: "form",
      id: "submit",
      change: "summary",
      fields: [
        {
          kind: "text",
          id: "summary",
          label: "全体のコメント",
          value: summary,
          placeholder: "全体のコメント (任意)",
          multiline: true,
        },
        {
          kind: "button",
          action: "submitSend",
          label: "レビューを送信",
          ...(shown.agent === undefined ? { disabled: "送り先の Agent がいません" } : {}),
        },
        { kind: "button", action: "submitCancel", label: "やめる" },
      ],
    },
  ];
}

function thread(comment: Comment): Thread {
  const pending = comment.state === "pending";
  return {
    id: `comment-${String(comment.id)}`,
    line: comment.end,
    ...(comment.start === comment.end ? {} : { fromLine: comment.start }),
    side: comment.side,
    comments: [
      {
        author: `${comment.kind === "question" ? "質問" : "コメント"} · ${pending ? "保留中" : "送信済み"}`,
        markdown: comment.body,
        ...(comment.sentAt === undefined
          ? {}
          : { time: new Date(comment.sentAt).toLocaleString("ja-JP") }),
      },
    ],
    actions: [
      ...(pending ? [{ name: "edit", label: "編集" }] : []),
      { name: "delete", label: "削除" },
    ],
  };
}

function fileHead(shown: Shown): PageNode | undefined {
  const { view, path } = shown;
  if (path === undefined) return undefined;
  const file = shown.files?.files.find((one) => one.path === path);
  const items: ToolbarItem[] = [{ kind: "text", text: path }];
  if (file?.oldPath !== undefined) items.push({ kind: "text", text: `(${file.oldPath} から)` });
  if (view !== undefined && !view.changed) items.push({ kind: "text", text: "変更なし" });
  if (file?.viewed === "changed") {
    items.push({
      kind: "text",
      text: view?.sinceReview === true ? "確認した時点からの差分" : "確認後に変更あり (• の行)",
      tone: "accent",
    });
  }
  if (file !== undefined) {
    items.push(
      {
        kind: "button",
        action: "viewed",
        label: file.viewed === "viewed" ? "確認済み ✓" : "確認済みにする",
      },
      { kind: "button", action: "viewedNext", label: "確認して次へ" },
    );
  }
  if (view?.notice !== undefined) items.push({ kind: "text", text: view.notice, tone: "warning" });
  return { type: "toolbar", id: "head", items };
}

function fileNode(shown: Shown): PageNode {
  const { view, path, composing, state } = shown;
  if (path === undefined) {
    return {
      type: "empty",
      id: FILE_NODE,
      message: shown.loading ? "差分を読んでいます…" : "変更はありません。",
    };
  }
  if (view === undefined || view.path !== path) {
    return { type: "empty", id: FILE_NODE, message: "ファイルを読んでいます…" };
  }
  if (view.binary === true) {
    return { type: "empty", id: FILE_NODE, message: "バイナリファイルです。" };
  }
  const comments = state.comments.filter((one) => one.path === path);
  if (!view.changed) {
    return {
      type: "codeView",
      id: FILE_NODE,
      source: { text: sides(view.lines).new },
      actions: VIEW_ACTIONS,
    };
  }
  const text = sides(view.lines);
  const marks: ViewMark[] = (view.sinceLines ?? []).map((line) => ({
    line,
    side: "new",
    glyph: "•",
    tone: "accent",
    hover: "確認後に変わった行",
  }));
  return {
    type: "diffView",
    id: FILE_NODE,
    layout: "inline",
    old: { text: text.old },
    new: { text: text.new },
    ...(marks.length === 0 ? {} : { marks }),
    threads: comments.map(thread),
    ...(composing === undefined || composing.path !== path
      ? {}
      : {
          composer: {
            id: composing.id,
            line: composing.end,
            ...(composing.start === composing.end ? {} : { fromLine: composing.start }),
            side: composing.side,
            value: composing.value,
            placeholder:
              composing.editing !== undefined
                ? "コメントを編集 (Cmd+Enter で保存)"
                : composing.kind === "question"
                  ? "この範囲について聞きたいこと (Cmd+Enter で送る)"
                  : state.mode === "review"
                    ? "コメント (Cmd+Enter でレビューに追加)"
                    : "コメント (Cmd+Enter で送る)",
            change: "composerChange",
            submit: {
              name: "composerSubmit",
              label:
                composing.editing !== undefined
                  ? "保存"
                  : composing.kind === "question"
                    ? "質問を送る"
                    : state.mode === "review"
                      ? "レビューに追加"
                      : "単発で送る",
            },
            cancel: { name: "composerCancel", label: "やめる" },
          },
        }),
    actions: VIEW_ACTIONS,
  };
}

/** The page's regions, top to bottom. */
export function render(shown: Shown): PageNode[] {
  const regions: PageNode[] = [toolbar(shown)];
  if (shown.state.scope.kind === "revision" || shown.pendingRevision) {
    regions.push(revisionForm(shown));
  }
  if (shown.error !== undefined) regions.push({ type: "text", id: "error", text: shown.error, tone: "error" });
  if (shown.notice !== undefined) regions.push({ type: "text", id: "notice", text: shown.notice, tone: "info" });
  if (shown.submitting !== undefined) regions.push(...submitRegions(shown, shown.submitting));
  const head = fileHead(shown);
  if (head !== undefined) regions.push(head);
  regions.push({
    type: "split",
    id: "body",
    direction: "vertical",
    size: 0.3,
    panes: [shown.list.render(), fileNode(shown)],
  });
  return regions;
}
