/**
 * What the review's web frame (`devhub/page/`, the standalone viewer's page
 * ported) and the `ui` part say to each other over `frame.post` and
 * `devhub.post`. The frame asks (`Request`) and is answered (`Response`),
 * each request once, with its value or the error's sentence; the part tells
 * the frame what changed (`FrameEvent`) without being asked.
 */
import type { Json, Theme } from "@devhub/api";
import type { Comment, FilesAnswer, ReviewState, Scope } from "../machine/protocol.js";

/** The page's one region: the frame. */
export const FRAME_ID = "review";

/** How the code is laid out; the person's choice, kept DevHub-wide (`ctx.storage`). */
export type Layout = "inline" | "split";
export const LAYOUT_KEY = "layout";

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
  /** The review's overall comment, as written so far (kept by the part, not stored). */
  readonly summary: string;
  readonly layout: Layout;
  readonly agent: { readonly id: string; readonly name: string } | null;
}

/** The scope's files: read (`files`), being read (both `null`), or the core's refusal (`error`). */
export interface FilesShown {
  readonly files: FilesAnswer | null;
  readonly error: string | null;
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
  | ({ readonly type: "files" } & FilesShown)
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
