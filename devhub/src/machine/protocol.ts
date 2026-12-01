/**
 * What the `machine` part answers the `ui` part (`ctx.part("machine").call`)
 * and what it calls on it: the methods, their arguments and their answers.
 * The shapes of the core's answers are the core's (`docs/architecture.md`,
 * "The boundary"), passed through as they are.
 */

/**
 * What the diff is taken against; its right side is always the work tree.
 * `branch` is the core's `--branch` (the base is the core's choice, named
 * in `FilesAnswer.diff.base`), `uncommitted` is `HEAD`, `revision` the text
 * the person wrote: `X` (from `X`) or `X...` (from the merge base of `X`
 * and `HEAD`).
 */
export type Scope =
  | { readonly kind: "branch" }
  | { readonly kind: "uncommitted" }
  | { readonly kind: "revision"; readonly revision: string };

/** A git status letter, as the core gives it. */
export type FileStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U";

export interface ReviewFile {
  readonly path: string;
  /** A rename's or a copy's path before. */
  readonly oldPath?: string;
  readonly status: FileStatus;
  /** The new side's blob id, or `"deleted"`: what a mark is made with. */
  readonly hash: string;
  /** Line counts; absent for a binary file. */
  readonly added?: number;
  readonly deleted?: number;
  /** A file git does not know (status `A`). */
  readonly untracked?: boolean;
  /** Its mark against now: `changed` when its content moved on since. */
  readonly viewed?: "viewed" | "changed";
}

export interface DiffInfo {
  /** The arguments git ran, `--branch` resolved to `--merge-base <base>`. */
  readonly args: readonly string[];
  /** The one revision or merge base the work tree is compared with. */
  readonly base: { readonly name: string; readonly commit: string } | null;
}

/** `files(scope)`. */
export interface FilesAnswer {
  readonly files: readonly ReviewFile[];
  /** Every mark of the diff, `path → id`, a file's that left the diff too. */
  readonly reviewed: Readonly<Record<string, string>>;
  readonly diff: DiffInfo;
}

export interface ViewLine {
  /** ` ` unchanged, `+` added, `-` deleted. */
  readonly k: " " | "+" | "-";
  /** One-based numbers on the old and the new side. */
  readonly o?: number;
  readonly n?: number;
  readonly t: string;
}

/** `view(scope, path, full)`. */
export interface ViewAnswer {
  readonly path: string;
  readonly status?: FileStatus;
  readonly oldPath?: string;
  /** False: a file with no change in this diff, drawn as it is. */
  readonly changed: boolean;
  /** Drawn against the snapshot of its mark (changed since viewed). */
  readonly sinceReview?: boolean;
  /** With `full`: the new side's lines changed since the mark (`•`). */
  readonly sinceLines?: readonly number[];
  readonly binary?: boolean;
  readonly notice?: string;
  readonly lines: readonly ViewLine[];
  /** Changes whenever the view does. */
  readonly version: string;
}

/** A file marked viewed with the content seen (`hash` from `files`), or a mark cleared (`""`). */
export interface Mark {
  readonly path: string;
  readonly hash: string;
}

/** `importMarks(scope, marks)`: marks made elsewhere (RV4's conversion). */
export interface ImportAnswer {
  readonly imported: number;
  readonly skipped: readonly { readonly path: string; readonly error: string }[];
}

/** `session()`: the review the core attached to. */
export interface SessionAnswer {
  /** The workspace root the core reviews (the git work tree's top). */
  readonly root: string;
  /** Whether the core runs the review in this part's process tree. */
  readonly owner: boolean;
}

/** A comment of the person's, a message to the Agent beside the area. */
export interface Comment {
  readonly id: number;
  /** Relative to the root. */
  readonly path: string;
  readonly side: "new" | "old";
  readonly start: number;
  readonly end: number;
  /** The lines it is on, as they were when it was written. */
  readonly quote: string;
  readonly body: string;
  readonly kind: "comment" | "question";
  readonly state: "pending" | "sent";
  /** When it was sent (ms since the epoch). */
  readonly sentAt?: number;
}

/**
 * The front-end's state of one Workspace, in `workspace.storage`
 * (`state.get`, `state.set`). The marks are the core's, not here.
 */
export interface ReviewState {
  readonly version: 1;
  readonly scope: Scope;
  /** Revisions written, the newest first. */
  readonly recent: readonly string[];
  readonly list: "tree" | "paths";
  /** A file changed since viewed is drawn against its snapshot. */
  readonly sinceViewed: boolean;
  readonly onlyUnviewed: boolean;
  /** How a comment goes: kept pending for one review, or sent at once. */
  readonly mode: "review" | "single";
  readonly nextId: number;
  readonly comments: readonly Comment[];
}

/**
 * What the `machine` part handles. Every method's arguments are JSON;
 * a refusal of the core's (a scope it does not take, a mark of content
 * that moved on) rejects with the core's sentence.
 */
export const MACHINE = {
  session: "session",
  files: "files",
  view: "view",
  mark: "mark",
  clearMarks: "clearMarks",
  importMarks: "importMarks",
  follow: "follow",
  unfollow: "unfollow",
  stateGet: "state.get",
  stateSet: "state.set",
} as const;

/** What the `machine` part calls on the `ui` part. */
export const UI = {
  /** `Changed`: the followed scope's files changed (or the read failed). */
  changed: "review.changed",
} as const;

/**
 * `review.changed`'s argument. The broker does not say which Workspace a
 * call to the `ui` part comes from, so it is here.
 */
export type Changed =
  | {
      readonly workspace: string;
      readonly scope: Scope;
      readonly files: FilesAnswer;
    }
  | {
      readonly workspace: string;
      readonly scope: Scope;
      /** The core's sentence, or why it could not be asked. */
      readonly error: string;
    };
