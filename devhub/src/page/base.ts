/**
 * The base of the diff as the page says it: its name, why it is the base, and
 * the others there are to choose instead, each with one press. No DOM.
 */
import type { DiffInfo, OtherBase } from "../machine/protocol.js";
import { said } from "../machine/sentences.js";

export interface BaseSaid {
  /** The base's name; the one being chosen, from the press on. */
  readonly name: string;
  readonly commit: string;
  /** Why it is the base, in a line; `null` when the person wrote it. */
  readonly why: string | null;
  /** What may be wrong with it, and what is being asked. */
  readonly notes: readonly string[];
  /** The bases to choose instead; `choose` is what choosing it asks (`chooseBase`). */
  readonly others: readonly { readonly name: string; readonly why: string; readonly choose: string }[];
}

const OTHER: Readonly<Record<OtherBase["by"], string>> = {
  pullRequest: "PR のベース",
  nearest: "分かれた元",
  default: "既定のブランチ",
};

export function baseSaid(diff: DiffInfo | null, choosing: string | null): BaseSaid | null {
  const base = diff?.base;
  if (!base) return null;
  const others = (base.others ?? []).map((one) => ({
    name: one.name,
    why: `${OTHER[one.by]}${one.automatic ? " (自動)" : ""} · ${String(one.commits)} コミット`,
    choose: one.automatic ? "" : one.name,
  }));
  if (choosing !== null) {
    const name = choosing === "" ? (others.find((one) => one.choose === "")?.name ?? base.name) : choosing;
    return { name, commit: "", why: "読んでいます…", notes: [], others: others.filter((one) => one.name !== name) };
  }
  const why = {
    choice: "このブランチの基準に選んだもの",
    pullRequest: `PR #${String(base.pullRequest)} のベース`,
    nearest: base.tied ? `分かれた元のブランチ (ほか ${String(base.tied)} 本も同じ近さ)` : "分かれた元のブランチ",
    default: "既定のブランチ",
    name: null,
  }[base.by];
  return {
    name: base.name,
    commit: base.commit.slice(0, 7),
    why,
    notes: [
      ...(base.guess ? ["履歴だけから選んだ基準です。違うときは、ほかの基準を選んでください。"] : []),
      ...(base.rewritten ? [`${base.name} は分かれたあとに書き換えられています。分かれたときのコミットと比べています。`] : []),
      ...(base.doubt ? [said(base.doubt)] : []),
      ...(base.asking ? ["GitHub に PR のベースを確かめています…"] : []),
    ],
    others,
  };
}

const OPERATION: Readonly<Record<string, string>> = {
  merge: "マージ",
  rebase: "リベース",
  "cherry-pick": "cherry-pick",
  revert: "revert",
};

/** What git has begun and not finished, in a line, and how many files are left with conflicts; `null` for nothing. */
export function operationSaid(operation: string, conflicted: number): string | null {
  if (operation === "") return null;
  const what = `${OPERATION[operation] ?? operation}の途中です。`;
  return conflicted === 0 ? what : `${what}競合が残っているファイル: ${String(conflicted)} 件`;
}

const NOTICES: Readonly<Record<string, string>> = {
  binary: "バイナリファイルです。",
  large: "ファイルが大きすぎるので表示しません。",
  largeDiff: "差分が大きすぎるので表示しません。",
  missing: "このファイルは作業ツリーにありません。",
  unmerged: "競合しています。解消すると差分が見られます。",
  conflict: "競合しています。両方の内容が印 (<<<<<<< と >>>>>>>) のあいだに残っています。",
};

/** The core's notice of a file's view, in Japanese. */
export function noticeSaid(view: { readonly notice?: string; readonly noticeCode?: string }): string | null {
  if (view.notice === undefined || view.notice === "") return null;
  return NOTICES[view.noticeCode ?? ""] ?? view.notice;
}
