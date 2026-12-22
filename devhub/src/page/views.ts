/**
 * The files' views read, kept by what each is of: the base, the file's
 * content and, for one changed since it was viewed, its mark. A view is
 * therefore never stale: a file that changed is another view. No DOM.
 */
import type { FilesAnswer, ReviewFile, ViewAnswer } from "../machine/protocol.js";

const VIEWS_KEPT = 40;

/** What the view of `path` is of: `file` when the diff has it, else what it is beside that diff. */
export function viewKey(
  files: FilesAnswer | null,
  scope: string,
  path: string,
  file: ReviewFile | undefined,
  full: boolean,
): string {
  if (!files || file === undefined) return JSON.stringify([scope, files?.listing, path]);
  return JSON.stringify([
    files.diff?.args,
    files.diff?.base?.commit,
    file.path,
    file.oldPath,
    file.status,
    file.hash,
    file.viewed === "changed" ? [files.reviewed[file.path], full] : null,
  ]);
}

export class Views {
  readonly #kept = new Map<string, ViewAnswer>();
  readonly #reading = new Map<string, Promise<ViewAnswer>>();

  get(key: string): ViewAnswer | undefined {
    const view = this.#kept.get(key);
    if (view !== undefined) {
      // The least recently shown goes first.
      this.#kept.delete(key);
      this.#kept.set(key, view);
    }
    return view;
  }

  /** The view of `key`: the one kept or being read, else read; `hash` is what the file must still be to be kept. */
  async read(key: string, hash: string | undefined, read: () => Promise<ViewAnswer>): Promise<ViewAnswer> {
    const kept = this.get(key);
    if (kept !== undefined) return kept;
    let reading = this.#reading.get(key);
    if (reading === undefined) {
      reading = read()
        .then((view) => {
          // Changed since it was listed: it is shown, and listed anew soon.
          if (view.hash === hash) {
            this.#kept.set(key, view);
            if (this.#kept.size > VIEWS_KEPT) this.#kept.delete([...this.#kept.keys()][0]!);
          }
          return view;
        })
        .finally(() => this.#reading.delete(key));
      this.#reading.set(key, reading);
    }
    return reading;
  }
}
