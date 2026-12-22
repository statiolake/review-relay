/** Choosing by some letters: a file of the diff to go to, or a branch, a tag or a commit to compare with. */
import { fuzzyMatch } from "../page/fuzzy.js";
import { ordered } from "../page/tree.js";
import { byId, el } from "./dom.js";
import { openFile, refresh } from "./go.js";
import { STATUS } from "./files.js";
import { Refusal } from "./part.js";
import { review, run, state } from "./state.js";

interface Choice {
  readonly id: string;
  readonly row: readonly HTMLElement[];
}

interface Chooser {
  readonly placeholder: string;
  readonly none: string;
  find(text: string): readonly Choice[] | Promise<readonly Choice[]>;
  choose(id: string): void;
}

const SHOWN = 100;
let now: Chooser | null = null;
let asked = 0;

const box = (): HTMLDialogElement => byId<HTMLDialogElement>("chooser");
const field = (): HTMLInputElement => byId<HTMLInputElement>("chooser-field");

export function setUpChooser(): void {
  field().addEventListener("input", () => void list());
  box().addEventListener("click", (event) => {
    if (event.target === box()) box().close();
    const row = (event.target as Element).closest<HTMLElement>("[role=option]");
    if (row === null || now === null) return;
    const { choose } = now;
    box().close();
    choose(row.dataset.id!);
  });
}

function open(chooser: Chooser): void {
  now = chooser;
  field().value = "";
  field().placeholder = chooser.placeholder;
  field().setAttribute("aria-label", chooser.placeholder);
  byId("chooser-list").replaceChildren();
  if (!box().open) box().showModal();
  field().focus();
  void list();
}

async function list(): Promise<void> {
  if (now === null) return;
  const at = ++asked;
  const into = byId("chooser-list");
  let choices: readonly Choice[];
  try {
    const found = now.find(field().value.trim());
    choices = found instanceof Promise ? await found : found;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (at === asked) into.replaceChildren(el("p", { class: "dh-field-note", "data-tone": "error" }, error.message));
    return;
  }
  // Written on since: a later list is on its way.
  if (at !== asked) return;
  into.replaceChildren(...choices.slice(0, SHOWN).map(({ id, row }, index) =>
    el("div", { class: "dh-row", role: "option", id: `choice-${String(index)}`, "data-id": id, "aria-selected": String(index === 0), "data-current": index === 0 }, ...row)));
  if (choices.length === 0) into.append(el("p", { class: "dh-caption" }, now.none));
  field().setAttribute("aria-activedescendant", choices.length === 0 ? "" : "choice-0");
  into.scrollTop = 0;
}

/** `text` with the letters at `at` told apart. */
function lettered(text: string, from: number, at: ReadonlySet<number>): (HTMLElement | string)[] {
  return [...text].map((letter, index) => (at.has(from + index) ? el("b", {}, letter) : letter));
}

export function chooseFile(): void {
  open({
    placeholder: "ファイルへ移動",
    none: "一致するファイルはありません。",
    find: (text) => {
      const files = ordered(review.shown.files, { ...review.shown.snapshot, onlyUnviewed: text === "" && review.shown.snapshot.onlyUnviewed });
      const hits = files
        .filter((file) => text !== "" || file.path !== state.path)
        .flatMap((file) => {
          const match = fuzzyMatch(text, file.path);
          return match === null ? [] : [{ file, match }];
        });
      if (text !== "") hits.sort((a, b) => b.match.score - a.match.score);
      return hits.slice(0, SHOWN).map(({ file, match }) => {
        const slash = file.path.lastIndexOf("/") + 1;
        const at = new Set(match.at);
        return {
          id: file.path,
          row: [
            el("span", { class: "letter", "data-status": file.status, title: STATUS[file.status] }, file.status),
            el("span", { class: "dh-row-text hit" },
              el("span", { class: "dh-row-title" }, ...lettered(file.path.slice(slash), slash, at)),
              el("span", { class: "dh-row-subtitle" }, ...lettered(file.path.slice(0, slash), 0, at))),
          ],
        };
      });
    },
    choose: (path) => openFile(path),
  });
}

const KIND = { branch: "ブランチ", remote: "リモート", tag: "タグ", commit: "コミット" };

export function chooseRevision(): void {
  open({
    placeholder: "比べるブランチ、タグ、コミット",
    none: "その名前のブランチ、タグ、コミットはありません。",
    find: async (text) =>
      (await review.revisions(text)).map(({ name, kind, commit, subject }) => ({
        id: name,
        row: [
          el("span", { class: "dh-row-text hit" },
            el("span", { class: "dh-row-title" }, name),
            el("span", { class: "dh-row-subtitle" }, `${KIND[kind]} · ${commit.slice(0, 7)} · ${subject}`)),
        ],
      })),
    choose: (name) => compareWith(name),
  });
}

/** Compares the branch with `base` from now on; "" is the one found for it. */
export function compareWith(base: string): void {
  const { scope } = review.shown.snapshot;
  const both = [review.chooseBase(base), ...(scope.kind === "branch" ? [] : [review.scope({ kind: "branch" })])];
  // Told before it is answered: the files are the ones compared with it.
  run(Promise.all(both).then(() => refresh(true)));
}
