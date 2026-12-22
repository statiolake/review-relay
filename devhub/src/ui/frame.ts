/**
 * What the review's web frame (`src/view/`) and the `ui` part say to each other over `frame.post` and
 * `devhub.post`. The frame asks (`Request`) and is answered (`Response`),
 * each request once, with its value or the error's sentence; the part tells
 * the frame what changed (`FrameEvent`) without being asked.
 */
import type { Json } from "@devhub/api";
import type { Comment, ElementComment, FilesAnswer, Located, PickedElement, ReviewState, Scope } from "../machine/protocol.js";

/** The page's one region: the frame. */
export const FRAME_ID = "review";

/** The Agent the person chose to send to: a key of the Workspace's storage (`workspace.storage`). */
export const AGENT_KEY = "agent";

/** How the code is laid out; the person's choice, kept DevHub-wide (`ctx.storage`). */
export type Layout = "inline" | "split";
export const LAYOUT_KEY = "layout";
/** Whether a long line is broken to fit; the person's choice, kept DevHub-wide (`ctx.storage`). */
export const WRAP_KEY = "wrap";

/** What is being written, and where the person is in the review: keys of the Workspace's storage, so that a pane closed or a DevHub started again loses neither. */
export const WRITING_KEY = "writing";
export const PLACE_KEY = "place";

/** Where words are written: on lines of a file (a comment or a question), over a comment (`edit`), or on the element picked. */
export type Place =
  | {
      readonly kind: "lines";
      readonly path: string;
      readonly side: "new" | "old";
      readonly start: number;
      readonly end: number;
      readonly ask: "comment" | "question";
    }
  | { readonly kind: "edit"; readonly id: number }
  | { readonly kind: "element"; readonly element: PickedElement };

/** Words written and neither added nor sent yet. */
export interface Draft {
  readonly place: Place;
  readonly text: string;
}

/** What is written and not sent, as it is kept (`WRITING_KEY`). */
export interface Writing {
  readonly drafts: readonly Draft[];
  /** The review's overall comment. */
  readonly summary: string;
}

/** Where a file was left: the row at the top of what is seen with how far down it is, and the row the cursor is on. */
export interface Left {
  readonly top: string | null;
  readonly offset: number;
  readonly cursor: string | null;
}

/** Where the person is in the review, as it is kept (`PLACE_KEY`): what the frame gave, given back to the next one. */
export interface Kept {
  readonly path: string | null;
  /** On a page of one column: the list of files, or the file. */
  readonly level: "files" | "file";
  /** The files' places, the one seen last at the end. */
  readonly left: readonly (readonly [path: string, left: Left])[];
  readonly closed: readonly string[];
  readonly filter: "all" | "pending" | "sent";
  /** Whether the comments, and the list of files, are wanted beside the file where there is room. */
  readonly column: boolean;
  readonly list: boolean;
  readonly filesWidth: number;
  readonly commentsWidth: number;
}

/** What the frame draws apart from the files: the Workspace's review and the Agent beside it. */
export interface Snapshot {
  /** The Workspace's folder (the machine's path). */
  readonly root: string;
  readonly scope: Scope;
  readonly list: ReviewState["list"];
  readonly sinceViewed: boolean;
  readonly onlyUnviewed: boolean;
  readonly mode: ReviewState["mode"];
  readonly comments: readonly Comment[];
  /** The comments on elements of DevHub's browser's pages. */
  readonly elements: readonly ElementComment[];
  /** The element the person picked whose comment is not written yet (kept by the part, not stored): its composer is open. */
  readonly picked: PickedElement | null;
  readonly layout: Layout;
  readonly wrap: boolean;
  /** The Workspace's Agents, for the person to choose the one a send goes to. */
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  /** The Agent a send goes to: the person's choice while it is one of `agents`, else the one beside; none when neither is. */
  readonly agent: AgentShown | null;
}

/**
 * The Agent the review goes to, as the frame draws it: its name, and with
 * `link` a chip that DevHub follows (`links.open`) as it does its own
 * `devhub:` chips. `link` is `null` on a DevHub without `links.open`.
 */
export interface AgentShown {
  readonly id: string;
  readonly name: string;
  readonly link: string | null;
}

/** An Agent's `devhub:` link: its id, as DevHub writes it (`formatDevhubLink`). */
export function agentLink(id: string): string {
  return `devhub:agent/${encodeURIComponent(id).replace(/:/gu, "%3A")}`;
}

/** A scope's files: read (`files`), being read (both `null`), or the core's refusal (`error`). */
export interface FilesShown {
  readonly files: FilesAnswer | null;
  readonly error: string | null;
  /** Where the comments' lines are in these files, by the comments' ids; one written since is where it was written. */
  readonly located: Readonly<Record<string, Located>>;
}

/** `scope`'s files, as they are told. */
export interface FilesTold extends FilesShown {
  readonly scope: Scope;
}

/** `hello`'s answer: everything the frame draws, at once. */
export interface Hello extends FilesShown {
  readonly snapshot: Snapshot;
  readonly writing: Writing;
  readonly place: Kept | null;
}

/** A line's colours (`colours`' answer): its text's runs from the start, each `[length, class]` flattened, the class an index into `COLOURS`. */
export type Runs = readonly number[];

/** What a run of code is, as DevHub's `--dh-code-<name>` tokens say it; the first is plain text. */
export const COLOURS = [
  "",
  "comment",
  "keyword",
  "string",
  "number",
  "type",
  "function",
  "variable",
  "property",
  "escape",
  "tag",
  "meta",
  "punctuation",
] as const;

export interface Request {
  readonly type: "request";
  readonly id: number;
  readonly op: string;
  readonly args: Readonly<Record<string, Json>>;
}

export type Response =
  | { readonly type: "response"; readonly id: number; readonly value: Json }
  | { readonly type: "response"; readonly id: number; readonly error: string };

export type FrameEvent =
  | { readonly type: "snapshot"; readonly snapshot: Snapshot }
  | ({ readonly type: "files" } & FilesTold)
  /** Show `path` at its new side's `line` (one-based): the Editor's place, a file link. */
  | { readonly type: "open"; readonly path: string; readonly line: number };

/** A frame's message as a `Request`, or why it is not one. */
export function parseRequest(message: Json): Request {
  const m = message as Partial<Record<string, Json>> | null;
  if (
    m === null ||
    typeof m !== "object" ||
    Array.isArray(m) ||
    m.type !== "request" ||
    typeof m.id !== "number" ||
    typeof m.op !== "string" ||
    typeof m.args !== "object" ||
    m.args === null ||
    Array.isArray(m.args)
  ) {
    throw new Error(`the review's frame sent what is not a request: ${JSON.stringify(message)}`);
  }
  return m as unknown as Request;
}
