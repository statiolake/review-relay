/**
 * The list of the diff's files: which are listed, in which order, and as the
 * rows of a tree. No DOM: what draws the list is given the rows.
 */
import type { ReviewFile } from "../machine/protocol.js";

export interface ListOptions {
  readonly list: "tree" | "paths";
  readonly onlyUnviewed: boolean;
}

export type Row =
  | { readonly kind: "file"; readonly path: string; readonly name: string; readonly depth: number; readonly file: ReviewFile }
  | {
      readonly kind: "dir";
      /** The folder's path, a chain of folders each alone in the last as one. */
      readonly path: string;
      readonly name: string;
      readonly depth: number;
      readonly open: boolean;
      /** How many files are under it, and how many of them are viewed. */
      readonly files: number;
      readonly viewed: number;
    };

interface Node {
  readonly dirs: Map<string, Node>;
  readonly files: { readonly name: string; readonly file: ReviewFile }[];
}

const isViewed = (file: ReviewFile): boolean => file.viewed === "viewed";

function treeOf(files: readonly ReviewFile[]): Node {
  const root: Node = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.dirs.get(part);
      if (next === undefined) node.dirs.set(part, (next = { dirs: new Map(), files: [] }));
      node = next;
    }
    node.files.push({ name: parts.at(-1)!, file });
  }
  return root;
}

function under(node: Node): ReviewFile[] {
  return [...node.files.map((one) => one.file), ...[...node.dirs.values()].flatMap(under)];
}

/** The files the list has: every one, or only those still to view. */
export function listed(files: readonly ReviewFile[], options: ListOptions): readonly ReviewFile[] {
  return options.onlyUnviewed ? files.filter((file) => !isViewed(file)) : files;
}

/** The list's rows; a folder in `closed` hides what is under it. */
export function rowsOf(
  files: readonly ReviewFile[],
  options: ListOptions,
  closed: ReadonlySet<string> = new Set(),
): Row[] {
  const shown = listed(files, options);
  if (options.list === "paths") {
    return [...shown]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((file) => ({ kind: "file", path: file.path, name: file.path, depth: 0, file }));
  }
  const rows: Row[] = [];
  const walk = (node: Node, prefix: string, depth: number): void => {
    for (const first of [...node.dirs.keys()].sort()) {
      let name = first;
      let child = node.dirs.get(first)!;
      while (child.files.length === 0 && child.dirs.size === 1) {
        const [only, next] = [...child.dirs][0]!;
        name += `/${only}`;
        child = next;
      }
      const path = prefix + name;
      const open = !closed.has(path);
      const all = under(child);
      rows.push({ kind: "dir", path, name, depth, open, files: all.length, viewed: all.filter(isViewed).length });
      if (open) walk(child, `${path}/`, depth + 1);
    }
    for (const { name, file } of node.files) rows.push({ kind: "file", path: file.path, name, depth, file });
  };
  walk(treeOf(shown), "", 0);
  return rows;
}

const orders = new WeakMap<readonly ReviewFile[], Map<string, readonly ReviewFile[]>>();

/** The list's files from top to bottom, those in closed folders too: what next and previous step over. Asked at every draw, and worked out once for a list. */
export function ordered(files: readonly ReviewFile[], { list, onlyUnviewed }: ListOptions): readonly ReviewFile[] {
  const known = orders.get(files) ?? new Map<string, readonly ReviewFile[]>();
  orders.set(files, known);
  const key = `${list} ${String(onlyUnviewed)}`;
  let order = known.get(key);
  if (order === undefined) {
    order = rowsOf(files, { list, onlyUnviewed }).flatMap((row) => (row.kind === "file" ? [row.file] : []));
    known.set(key, order);
  }
  return order;
}
