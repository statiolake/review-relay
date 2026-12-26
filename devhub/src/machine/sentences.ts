/**
 * The core's sentences in Japanese, by their code (`Sentence`, the core's
 * `internal/workspace/sentence.go`). One this does not know is said as the
 * core says it.
 */
import type { Sentence } from "./protocol.js";

const SAID: Readonly<Record<string, (...values: string[]) => string>> = {
  notGit: (folder) => `${folder} は git のリポジトリの中にないので、差分を出せません。`,
  noCommit: () => "このブランチにはまだコミットがないので、比べる相手がありません。最初のコミットをすると見られます。",
  noBase: () =>
    "基準のブランチが見つかりません。このブランチと履歴を共有するブランチがほかにないためです。「ブランチ、タグ、コミットを選ぶ」で比べる相手を選んでください。",
  noShared: (base) => `${base} はこのブランチと履歴を共有していないので、比べられません。別の基準を選んでください。`,
  shallow: () =>
    "履歴の一部しかないクローン (shallow clone) なので、分かれたところが分かりません。git fetch --unshallow を実行してから再読込してください。",
  noRevision: (name) => `「${name}」というブランチ、タグ、コミットはありません。名前を確かめるか、git fetch してください。`,
  choiceGone: (name) => `このブランチの基準に選んだ ${name} とは、いまは比べられません。別の基準を選んでください。`,
  noGh: () => "gh が見つからないので、PR のベースを確かめられません。",
  ghTimeout: (seconds) => `gh が ${seconds} 秒たっても答えないので、PR のベースを確かめられません。再読込でもう一度確かめます。`,
  ghFailed: (said) => `gh で PR のベースを確かめられませんでした: ${said}`,
  prElsewhere: (number, base, repository) =>
    `PR #${number} のベースは ${repository} の ${base} ですが、そのリポジトリはこのクローンのリモートにありません。`,
  prNotFetched: (number, remote, base) =>
    `PR #${number} のベース ${remote}/${base} がこのクローンにありません。git fetch ${remote} ${base} を実行してください。`,
  prFetchFailed: (number, remote, base, why) =>
    `PR #${number} のベース ${remote}/${base} を取り込めませんでした。手元のものが古いか、ないかもしれません。git fetch ${remote} ${base} を実行してから再読込してください: ${why}`,
  notInDiff: (path) => `${path} はもうこの差分にありません。`,
  movedOn: (path) => `${path} は見ているあいだに変わりました。もう一度見てから、確認済みにしてください。`,
};

export function said(sentence: Sentence): string {
  return SAID[sentence.code]?.(...(sentence.values ?? [])) ?? sentence.text;
}
