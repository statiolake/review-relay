/**
 * The front-end's state of one Workspace, kept in `workspace.storage`
 * under `review` (per folder and machine, on the Mac), as DevHub's
 * `review.json` kept it: the scope, the toggles and the comments. The marks are the core's, on the machine.
 *
 * What is read is checked: a value that is not a `ReviewState` is an error
 * naming what is wrong, never taken for an empty one.
 */
import type { Json, Storage } from "@devhub/api";
import { parseScope } from "./scope.js";
import {
  parseElement,
  STATE_CHANGED,
  type Comment,
  type ElementComment,
  type ReviewState,
} from "./protocol.js";

export const STATE_KEY = "review";

export const INITIAL_STATE: ReviewState = {
  version: 1,
  scope: { kind: "branch" },
  list: "tree",
  sinceViewed: true,
  onlyUnviewed: false,
  mode: "review",
  nextId: 1,
  comments: [],
  elements: [],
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

function lines(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value)) fail(what, "a list of lines");
  return value.map((line, index) => text(line, `${what}[${String(index)}]`));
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
    ...(c.before === undefined ? {} : { before: lines(c.before, `${what}.before`) }),
    ...(c.after === undefined ? {} : { after: lines(c.after, `${what}.after`) }),
    body: text(c.body, `${what}.body`),
    kind: oneOf(c.kind, `${what}.kind`, ["comment", "question"]),
    state: oneOf(c.state, `${what}.state`, ["pending", "sent"]),
    ...(c.sentAt === undefined ? {} : { sentAt: count(c.sentAt, `${what}.sentAt`, 0) }),
  };
}

function elementComment(value: unknown, what: string): ElementComment {
  const c = record(value, what);
  return {
    id: count(c.id, `${what}.id`, 1),
    element: parseElement(c.element, `the review's state: ${what}.element`),
    body: text(c.body, `${what}.body`),
    state: oneOf(c.state, `${what}.state`, ["pending", "sent"]),
    ...(c.sentAt === undefined ? {} : { sentAt: count(c.sentAt, `${what}.sentAt`, 0) }),
  };
}

/** A `ReviewState` from what was stored or sent, checked whole. */
export function parseState(value: unknown): ReviewState {
  const s = record(value, "the value");
  if (s.version !== 1) fail("version", "1");
  if (!Array.isArray(s.comments)) fail("comments", "a list");
  const comments = s.comments.map((c, index) => comment(c, `comments[${String(index)}]`));
  // A state kept before comments on elements were is one with none.
  if (s.elements !== undefined && !Array.isArray(s.elements)) fail("elements", "a list");
  const elements = (s.elements ?? []).map((c: unknown, index: number) =>
    elementComment(c, `elements[${String(index)}]`),
  );
  const nextId = count(s.nextId, "nextId", 1);
  const used = new Set<number>();
  for (const c of [...comments, ...elements]) {
    if (used.has(c.id)) fail(`comments' id ${String(c.id)}`, "used once");
    if (c.id >= nextId) fail("nextId", `above every comment's id (${String(c.id)})`);
    used.add(c.id);
  }
  return {
    version: 1,
    // One kept with a revision as its scope is the branch's: what it is
    // compared with is the branch's base, the core's to keep.
    scope:
      (s.scope as { kind?: unknown } | null)?.kind === "revision"
        ? { kind: "branch" }
        : parseScope(s.scope, "the review's state: scope"),
    list: oneOf(s.list, "list", ["tree", "paths"]),
    sinceViewed: boolean(s.sinceViewed, "sinceViewed"),
    onlyUnviewed: boolean(s.onlyUnviewed, "onlyUnviewed"),
    mode: oneOf(s.mode, "mode", ["review", "single"]),
    nextId,
    comments,
    elements,
  };
}

/** `workspace.storage`, as far as the state uses it. */
export type StateStorage = Pick<Storage, "get" | "set">;

/** The Workspace's state; `INITIAL_STATE` when none was kept. */
export async function readState(storage: StateStorage): Promise<ReviewState> {
  const kept = await storage.get(STATE_KEY);
  return kept === undefined ? INITIAL_STATE : parseState(kept);
}

/**
 * Keeps `value`, checked, over `read`: the state the caller read and
 * changed. When what is kept is no longer `read` (written elsewhere since),
 * nothing is written and the refusal says so (`STATE_CHANGED`): a state
 * never goes over one its writer has not read. What is kept is what
 * `readState` gives back.
 */
export async function writeState(
  storage: StateStorage,
  value: unknown,
  read: unknown,
): Promise<ReviewState> {
  const state = parseState(value);
  const was = parseState(read);
  const kept = await readState(storage);
  if (JSON.stringify(kept) !== JSON.stringify(was)) throw new Error(STATE_CHANGED);
  await storage.set(STATE_KEY, state as unknown as Json);
  return state;
}
