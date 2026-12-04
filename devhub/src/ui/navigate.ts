/**
 * Two-way navigation with the Editor (`editor-extensions.md`, "Two-way
 * navigation with the Editor"): the pure parts. The page's use of them is
 * `review.ts` (and the frame's `o`, `devhub/page/app.js`); the part's
 * registration (the palette's Open Current File, file links) is `index.ts`.
 */

/** The Editor's current window, as the page sees it. */
export interface EditorAt {
  readonly workspace: string;
  /** The file in the Workspace's folder's own paths (the machine's). */
  readonly file: string;
  /** The primary cursor's line (one-based). */
  readonly line: number;
}

/** `file` as a path under `root` (the core's), else `undefined` when it is outside. */
export function relativeTo(root: string, file: string): string | undefined {
  const base = root.endsWith("/") ? root : `${root}/`;
  return file.startsWith(base) && file.length > base.length ? file.slice(base.length) : undefined;
}

/** `path` under `root`, as the Editor names it. */
export function absoluteIn(root: string, path: string): string {
  return `${root.endsWith("/") ? root.slice(0, -1) : root}/${path}`;
}
