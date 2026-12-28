/**
 * What the `machine` part answers the `ui` part (`ctx.part("machine").call`)
 * and what it calls on it: the methods, their arguments and their answers.
 * The shapes of the core's answers are the core's (`docs/architecture.md`,
 * "The boundary"), passed through as they are.
 */

/**
 * What the diff is taken against; its right side is always the work tree.
 * `branch` is the core's `--branch` (the base is the core's choice or the
 * person's, `chooseBase`, named in `FilesAnswer.diff.base` with how it was
 * chosen), `uncommitted` is `HEAD`.
 */
export type Scope = {
  readonly kind: "branch" | "uncommitted";
};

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
  readonly base: DiffBase | null;
}

export interface DiffBase {
  readonly name: string;
  readonly commit: string;
  /** How it was chosen: by the person for this branch (`choice`), `branch`'s base by the core, else the scope's own (`name`). */
  readonly by: "choice" | "pullRequest" | "nearest" | "default" | "name";
  /** The number of the pull request whose base it is. */
  readonly pullRequest?: number;
  /** How many more branches fit as well. */
  readonly tied?: number;
  /** The base was rewritten since this branch was cut from it: `commit` is where that was. */
  readonly rewritten?: boolean;
  /** Why the base chosen, or a pull request's, could not be known or taken: this may not be it. */
  readonly doubt?: Sentence;
  /** Read from the history alone, which cannot tell a branch this one was cut from from one cut from it: it may not be the base. */
  readonly guess?: boolean;
  /** GitHub is being asked for the pull request, whose base may correct this one. */
  readonly asking?: boolean;
  /** Other bases to compare this branch with (`branch`'s). */
  readonly others?: readonly OtherBase[];
}

export interface OtherBase {
  readonly name: string;
  readonly by: "pullRequest" | "nearest" | "default";
  /** How many commits of this branch that one does not have. */
  readonly commits: number;
  /** The one taken when the person chooses none. */
  readonly automatic?: boolean;
}

/** A branch, a tag or a commit to compare with (`revisions(text)`); `name` is what `chooseBase` takes. */
export interface Revision {
  readonly name: string;
  readonly kind: "branch" | "remote" | "tag" | "commit";
  readonly commit: string;
  readonly subject: string;
}

/** Where a comment's lines are now (`locate`): the lines given, `outdated`, when their text is gone. */
export interface Located {
  readonly start: number;
  readonly end: number;
  readonly outdated?: boolean;
}

/** What the core says to a person: what it is, what it names, and in English. */
export interface Sentence {
  readonly code: string;
  readonly values?: readonly string[];
  readonly text: string;
}

/** `files(scope)`. */
export interface FilesAnswer {
  readonly files: readonly ReviewFile[];
  /** Every mark of the diff, `path → id`, a file's that left the diff too. */
  readonly reviewed: Readonly<Record<string, string>>;
  readonly diff: DiffInfo;
  /** What git has begun in the work tree and not finished (`merge`, `rebase`, `cherry-pick`, `revert`), or "". */
  readonly operation: string;
  /** Names this answer: `view` and `mark` given it do not read the diff's files again for a file that is as it was. */
  readonly listing: string;
}

export interface ViewLine {
  /** ` ` unchanged, `+` added, `-` deleted. */
  readonly k: " " | "+" | "-";
  /** One-based numbers on the old and the new side. */
  readonly o?: number;
  readonly n?: number;
  readonly t: string;
}

/** `view(scope, path, full, listing)`. */
export interface ViewAnswer {
  readonly path: string;
  readonly status?: FileStatus;
  readonly oldPath?: string;
  /** The new side's id (`ReviewFile.hash`) it was drawn from. */
  readonly hash?: string;
  /** False: a file with no change in this diff, drawn as it is. */
  readonly changed: boolean;
  /** Drawn against the snapshot of its mark (changed since viewed). */
  readonly sinceReview?: boolean;
  /** With `full`: the new side's lines changed since the mark (`•`). */
  readonly sinceLines?: readonly number[];
  readonly binary?: boolean;
  readonly notice?: string;
  /** Which of the core's notices it is. */
  readonly noticeCode?: string;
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
  /** Up to three lines of its side just above and just below, which tell its lines from others that read the same. */
  readonly before?: readonly string[];
  readonly after?: readonly string[];
  readonly body: string;
  readonly kind: "comment" | "question";
  readonly state: "pending" | "sent";
  /** When it was sent (ms since the epoch). */
  readonly sentAt?: number;
}

/**
 * An element of a page in DevHub's browser, as the person picked it
 * (DevHub's `browser.pickElement`): what finds it again, nothing more.
 */
export interface PickedElement {
  readonly url: string;
  readonly title: string;
  readonly selector: string;
  readonly xpath: string;
  readonly tag: string;
  /** What it says, folded, at most 200 characters (DevHub's). */
  readonly text: string;
  /** Its box in the viewport, in CSS pixels, when it was picked. */
  readonly box: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/**
 * A `PickedElement` from what DevHub answered, the frame sent or was kept,
 * checked whole; `what` names it in the refusal.
 */
export function parseElement(value: unknown, what: string): PickedElement {
  const record = (one: unknown, name: string): Record<string, unknown> => {
    if (typeof one !== "object" || one === null || Array.isArray(one))
      throw new Error(`${name} must be an object`);
    return one as Record<string, unknown>;
  };
  const text = (one: unknown, name: string): string => {
    if (typeof one !== "string") throw new Error(`${name} must be a string`);
    return one;
  };
  const number = (one: unknown, name: string): number => {
    if (typeof one !== "number" || !Number.isFinite(one)) throw new Error(`${name} must be a number`);
    return one;
  };
  const e = record(value, what);
  const box = record(e.box, `${what}.box`);
  return {
    url: text(e.url, `${what}.url`),
    title: text(e.title, `${what}.title`),
    selector: text(e.selector, `${what}.selector`),
    xpath: text(e.xpath, `${what}.xpath`),
    tag: text(e.tag, `${what}.tag`),
    text: text(e.text, `${what}.text`),
    box: {
      x: number(box.x, `${what}.box.x`),
      y: number(box.y, `${what}.box.y`),
      width: number(box.width, `${what}.box.width`),
      height: number(box.height, `${what}.box.height`),
    },
  };
}

/** A comment of the person's on an element of a page in DevHub's browser. */
export interface ElementComment {
  readonly id: number;
  readonly element: PickedElement;
  readonly body: string;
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
  readonly list: "tree" | "paths";
  /** A file changed since viewed is drawn against its snapshot. */
  readonly sinceViewed: boolean;
  readonly onlyUnviewed: boolean;
  /** How a comment goes: kept pending for one review, or sent at once. */
  readonly mode: "review" | "single";
  /** The next id of a comment, on lines or on an element: one count for both. */
  readonly nextId: number;
  readonly comments: readonly Comment[];
  /** Comments on elements of DevHub's browser's pages; absent in what was kept means none. */
  readonly elements: readonly ElementComment[];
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
  chooseBase: "chooseBase",
  /** `revisions(text)`: the branches, tags and commits there are to compare with, by what their names hold. */
  revisions: "revisions",
  /** `locate(scope, listing, comments)`: where each comment's lines are now, by its id. */
  locate: "locate",
  /** `reread(scope)`, of the page shown: followed if it is not yet, its base found anew, GitHub asked again, and it is told whether or not it changed. */
  reread: "reread",
  importMarks: "importMarks",
  follow: "follow",
  unfollow: "unfollow",
  stateGet: "state.get",
  stateSet: "state.set",
} as const;

/**
 * `state.set(next, read)` writes `next` only over `read`, the state the
 * caller read: when what is kept is no longer that, it is refused with a
 * sentence carrying this, and nothing is written.
 */
export const STATE_CHANGED = "the review's state changed since it was read";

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
