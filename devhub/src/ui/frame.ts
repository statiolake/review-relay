/**
 * What the review's web frame (`devhub/page/`, the standalone viewer's page
 * ported) and the `ui` part say to each other over `frame.post` and
 * `devhub.post`. The frame asks (`Request`) and is answered (`Response`),
 * each request once, with its value or the error's sentence; the part tells
 * the frame what changed (`FrameEvent`) without being asked.
 */
import type { Json, Theme } from "@devhub/api";
import type { Comment, ElementComment, FilesAnswer, PickedElement, ReviewState, Scope } from "../machine/protocol.js";

/** The page's one region: the frame. */
export const FRAME_ID = "review";

/** The Agent the person chose to send to: a key of the Workspace's storage (`workspace.storage`). */
export const AGENT_KEY = "agent";

/** How the code is laid out; the person's choice, kept DevHub-wide (`ctx.storage`). */
export type Layout = "inline" | "split";
export const LAYOUT_KEY = "layout";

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

/** What the frame draws apart from the files: the Workspace's review and the Agent beside it. */
export interface Snapshot {
  /** The Workspace's folder (the machine's path). */
  readonly root: string;
  readonly scope: Scope;
  readonly recent: readonly string[];
  readonly list: ReviewState["list"];
  readonly sinceViewed: boolean;
  readonly onlyUnviewed: boolean;
  readonly mode: ReviewState["mode"];
  readonly comments: readonly Comment[];
  /** The comments on elements of DevHub's browser's pages. */
  readonly elements: readonly ElementComment[];
  /** The element the person picked whose comment is not written yet (kept by the part, not stored): its composer is open. */
  readonly picked: PickedElement | null;
  /** The review's overall comment, as written so far (kept by the part, not stored). */
  readonly summary: string;
  /** What the frame was writing (kept by the part, not stored), for a frame drawn anew. */
  readonly drafts: readonly Draft[];
  readonly layout: Layout;
  /** The Workspace's Agents, for the person to choose the one a send goes to. */
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  /** The Agent a send goes to: the person's choice while it is one of `agents`, else the one beside; none when neither is. */
  readonly agent: AgentShown | null;
}

/**
 * The Agent the review goes to, as the frame draws it: a pill, and with
 * `link` a link chip that DevHub follows (`links.open`) as it does its own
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
}

/** `scope`'s files, as they are told. */
export interface FilesTold extends FilesShown {
  readonly scope: Scope;
}

/** `hello`'s answer: everything the frame draws, at once. */
export interface Hello extends FilesShown {
  readonly snapshot: Snapshot;
  readonly theme: Theme;
}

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
  | { readonly type: "theme"; readonly theme: Theme }
  /** Show `path` at its new side's `line` (one-based): the Editor's place, a file link. */
  | { readonly type: "open"; readonly path: string; readonly line: number }
  /** A sentence for the person (the toast). */
  | { readonly type: "notice"; readonly text: string };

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
