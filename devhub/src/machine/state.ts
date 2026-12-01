/**
 * The front-end's state of one Workspace, kept in `workspace.storage`
 * under `review` (per folder and machine, on the Mac), as DevHub's
 * `review.json` kept it: the scope, the revisions written, the toggles and
 * the comments. The marks are the core's, on the machine.
 *
 * What is read is checked: a value that is not a `ReviewState` is an error
 * naming what is wrong, never taken for an empty one.
 */
import type { Json, Storage } from "@devhub/api";
import { parseScope } from "./scope.js";
import type { Comment, ReviewState } from "./protocol.js";

export const STATE_KEY = "review";

/** How many revisions written are kept. */
export const RECENT_KEPT = 10;

export const INITIAL_STATE: ReviewState = {
  version: 1,
  scope: { kind: "branch" },
  recent: [],
  list: "tree",
  sinceViewed: true,
  onlyUnviewed: false,
  mode: "review",
  nextId: 1,
  comments: [],
};

type Loose = Record<string, unknown>;

function fail(what: string, must: string): never {
  throw new Error(`the review's state: ${what} must be ${must}`);
}

function record(value: unknown, what: string): Loose {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail(what, "an object");
  return value as Loose;
}

function oneOf<T extends string>(value: unknown, what: string, choices: readonly T[]): T {
  if (typeof value !== "string" || !choices.includes(value as T))
    fail(what, choices.join(" or "));
  return value as T;
}

function boolean(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") fail(what, "true or false");
  return value;
}

function count(value: unknown, what: string, least: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < least)
    fail(what, `an integer of at least ${String(least)}`);
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") fail(what, "a string");
  return value;
}

function comment(value: unknown, what: string): Comment {
  const c = record(value, what);
  const start = count(c.start, `${what}.start`, 1);
  const end = count(c.end, `${what}.end`, start);
  return {
    id: count(c.id, `${what}.id`, 1),
    path: text(c.path, `${what}.path`),
    side: oneOf(c.side, `${what}.side`, ["new", "old"]),
    start,
    end,
    quote: text(c.quote, `${what}.quote`),
    body: text(c.body, `${what}.body`),
    kind: oneOf(c.kind, `${what}.kind`, ["comment", "question"]),
    state: oneOf(c.state, `${what}.state`, ["pending", "sent"]),
    ...(c.sentAt === undefined ? {} : { sentAt: count(c.sentAt, `${what}.sentAt`, 0) }),
  };
}

/** A `ReviewState` from what was stored or sent, checked whole. */
export function parseState(value: unknown): ReviewState {
  const s = record(value, "the value");
  if (s.version !== 1) fail("version", "1");
  if (!Array.isArray(s.recent)) fail("recent", "a list of revisions");
  if (!Array.isArray(s.comments)) fail("comments", "a list");
  const comments = s.comments.map((c, index) => comment(c, `comments[${String(index)}]`));
  const nextId = count(s.nextId, "nextId", 1);
  const used = new Set<number>();
  for (const c of comments) {
    if (used.has(c.id)) fail(`comments' id ${String(c.id)}`, "used once");
    if (c.id >= nextId) fail("nextId", `above every comment's id (${String(c.id)})`);
    used.add(c.id);
  }
  return {
    version: 1,
    scope: parseScope(s.scope, "the review's state: scope"),
    recent: s.recent
      .map((r, index) => text(r, `recent[${String(index)}]`))
      .slice(0, RECENT_KEPT),
    list: oneOf(s.list, "list", ["tree", "paths"]),
    sinceViewed: boolean(s.sinceViewed, "sinceViewed"),
    onlyUnviewed: boolean(s.onlyUnviewed, "onlyUnviewed"),
    mode: oneOf(s.mode, "mode", ["review", "single"]),
    nextId,
    comments,
  };
}

/** `workspace.storage`, as far as the state uses it. */
export type StateStorage = Pick<Storage, "get" | "set">;

/** The Workspace's state; `INITIAL_STATE` when none was kept. */
export async function readState(storage: StateStorage): Promise<ReviewState> {
  const kept = await storage.get(STATE_KEY);
  return kept === undefined ? INITIAL_STATE : parseState(kept);
}

/** Keeps `value`, checked; what is kept is what `readState` gives back. */
export async function writeState(
  storage: StateStorage,
  value: unknown,
): Promise<ReviewState> {
  const state = parseState(value);
  await storage.set(STATE_KEY, state as unknown as Json);
  return state;
}
