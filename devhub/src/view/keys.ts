/**
 * What can be done on the page, each with its name and its keys: a button's
 * tooltip, a menu's row, the list of keys and what a key does are all from
 * here. What each does is `commands.ts`.
 *
 * Keys are written as DevHub writes them (`<C-d>`, `gg`, `<D-e>`) and said as
 * its keycaps say them (`Ctrl+D`). `D` is the platform's command key: ⌘ on a
 * Mac, where Ctrl is left to the text system and the Vim keys, and Ctrl
 * elsewhere.
 */

interface Said {
  readonly say: string;
  readonly keys: readonly string[];
}

const c = (say: string, ...keys: readonly string[]): Said => ({ say, keys });

export const COMMANDS = {
  down: c("下の行へ (5j のように回数をつけられる)", "j", "ArrowDown"),
  up: c("上の行へ", "k", "ArrowUp"),
  first: c("先頭へ", "gg"),
  last: c("末尾へ", "G"),
  halfDown: c("半ページ下へ", "<C-d>"),
  halfUp: c("半ページ上へ", "<C-u>"),
  nextFile: c("次のファイル", "}"),
  previousFile: c("前のファイル", "{"),
  nextChange: c("次の変更", "]"),
  previousChange: c("前の変更", "["),
  unfold: c("変更のない行を表示", "Enter"),
  find: c("ファイル内を検索", "/", "<D-f>"),
  nextMatch: c("次の一致", "n"),
  previousMatch: c("前の一致", "p", "N"),
  files: c("ファイルへ移動", "<D-e>"),
  editor: c("エディタで開く", "o"),

  comment: c("コメント", "a"),
  question: c("質問", "A"),
  select: c("行を選ぶ", "V"),
  nextComment: c("次のコメント (ファイルをまたぐ)", "<C-n>"),
  previousComment: c("前のコメント (ファイルをまたぐ)", "<C-p>"),
  edit: c("コメントを編集", "e"),
  delete: c("コメントを削除", "x", "dd"),
  open: c("コメントを開く", "zo"),
  close: c("コメントを畳む", "zc"),
  openAll: c("コメントをすべて表示", "zR"),
  closeAll: c("コメントをすべて隠す", "zm"),
  comments: c("コメントの一覧", "C"),
  submit: c("レビューを送信", "S"),

  viewed: c("確認済みにする / 戻す", "<Space>"),
  viewedNext: c("確認済みにして次の未確認へ", "v"),
  since: c("確認後の変更だけ / すべての変更", "t"),
  onlyUnviewed: c("未確認のファイルだけ", "u"),
  list: c("ツリー / 一覧", "T"),
  reread: c("再読込", "R"),
  clearMarks: c("確認済みの印をすべて消す", "X"),
  help: c("キーの一覧", "?"),
} as const satisfies Readonly<Record<string, Said>>;

export type Keyed = keyof typeof COMMANDS;

/** The list of keys, as it is read. */
export const HELP: readonly { readonly title: string; readonly commands: readonly Keyed[] }[] = [
  {
    title: "移動",
    commands: ["down", "up", "halfDown", "halfUp", "first", "last", "nextChange", "previousChange", "nextFile", "previousFile", "files", "find", "nextMatch", "previousMatch", "unfold", "editor"],
  },
  {
    title: "コメント",
    commands: ["comment", "question", "select", "nextComment", "previousComment", "edit", "delete", "open", "close", "openAll", "closeAll", "comments", "submit"],
  },
  { title: "レビュー", commands: ["viewed", "viewedNext", "since", "onlyUnviewed", "list", "reread", "clearMarks", "help"] },
];

export const MAC = navigator.platform.startsWith("Mac");

const NAMES: Readonly<Record<string, string>> = { Space: "Space", Enter: MAC ? "↩" : "Enter", CR: MAC ? "↩" : "Enter", Esc: "Esc", ArrowDown: "↓", ArrowUp: "↑" };
const MODIFIERS: Readonly<Record<string, string>> = MAC ? { C: "⌃", D: "⌘" } : { C: "Ctrl+", D: "Ctrl+" };

/** A sequence's keys as they are printed, one word for each. */
export function printed(keys: string): readonly string[] {
  if (NAMES[keys] !== undefined) return [NAMES[keys]];
  return (keys.match(/<[^>]+>|./gu) ?? []).map((key) => {
    const inner = /^<(.+)>$/u.exec(key)?.[1];
    if (inner === undefined) return key;
    const [name, modifier] = inner.split("-").reverse() as [string, string?];
    return `${modifier === undefined ? "" : MODIFIERS[modifier]!}${NAMES[name] ?? name.toUpperCase()}`;
  });
}

/** A command's keys, as a tooltip says them. */
export const keysOf = (id: Keyed): string => printed(COMMANDS[id].keys[0]!).join(" ");

/** A command's name and its keys: a button's tooltip. */
export const titled = (id: Keyed, say: string = COMMANDS[id].say): string => `${say} (${keysOf(id)})`;

/** The keys that send or add what is written. */
export const DONE = printed("<D-CR>")[0]!;

const commandKey = (event: KeyboardEvent): boolean => (MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);

export const isDone = (event: KeyboardEvent): boolean => event.key === "Enter" && commandKey(event);

/** A key pressed, in the notation above, all it may be: Ctrl+E is both `<C-e>` and, where it is the command key, `<D-e>`. */
function notations(event: KeyboardEvent): string[] {
  if (event.altKey) return [];
  const name = event.key === " " ? "<Space>" : event.key;
  if (!event.ctrlKey && !event.metaKey) return [name];
  const letter = event.key.toLowerCase();
  return [...(event.ctrlKey && !event.metaKey ? [`<C-${letter}>`] : []), ...(commandKey(event) ? [`<D-${letter}>`] : [])];
}

const BOUND = new Map<string, Keyed>(
  (Object.entries(COMMANDS) as [Keyed, Said][]).flatMap(([id, { keys }]) => keys.map((key) => [key, id] as const)),
);
/** The first keys of the sequences of two. */
const FIRST = new Set([...BOUND.keys()].filter((key) => key.length === 2).map((key) => key[0]!));
const SECOND_WITHIN = 800;

const typed = { count: "", first: "", at: 0 };

/** What a key asks for, with how many times; `taken` when it is the page's even so (a count, the first of two). */
export function commandAt(event: KeyboardEvent): { readonly id: Keyed; readonly count: number } | "taken" | null {
  const names = notations(event);
  const command = event.ctrlKey || event.metaKey;
  if (!command && /^[0-9]$/u.test(event.key) && (event.key !== "0" || typed.count !== "")) {
    typed.count += event.key;
    return "taken";
  }
  const first = Date.now() - typed.at < SECOND_WITHIN ? typed.first : "";
  const count = Math.max(1, Math.min(Number(typed.count || "1"), 100_000));
  typed.first = "";
  const pair = first === "" ? undefined : BOUND.get(first + event.key);
  if (pair === undefined && !command && FIRST.has(event.key)) {
    typed.first = event.key;
    typed.at = Date.now();
    return "taken";
  }
  typed.count = "";
  const id = pair ?? names.map((name) => BOUND.get(name)).find((one) => one !== undefined);
  if (id !== undefined) return { id, count };
  // Any other letter is the page's too: it means nothing, here or to what is around the page.
  return !command && !event.altKey && event.key.length === 1 ? "taken" : null;
}
