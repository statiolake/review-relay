/**
 * A scope as the core's diff arguments (`scope=` of every request about
 * files). Which forms are taken, and what a name means, is the core's rule
 * (`workspace.WithScope`):
 * anything else it refuses with a sentence saying what to write, so this
 * only says the person's `X...` the core's way.
 */
import type { Scope } from "./protocol.js";

export function scopeArgs(scope: Scope): string[] {
  switch (scope.kind) {
    case "branch":
      return ["--branch"];
    case "uncommitted":
      return ["HEAD"];
    case "revision": {
      const text = scope.revision.trim();
      return text.endsWith("...") && text.length > 3
        ? ["--merge-base", text.slice(0, -3)]
        : [text];
    }
  }
}

/** A request path about files of `scope`, with more of the query. */
export function scopedPath(
  path: string,
  scope: Scope,
  query: Readonly<Record<string, string>> = {},
): string {
  const params = new URLSearchParams(query);
  params.set("scope", JSON.stringify(scopeArgs(scope)));
  return `${path}?${params.toString()}`;
}

/** A scope read from a part's arguments: a mistake is said, never guessed. */
export function parseScope(value: unknown, what = "scope"): Scope {
  const record = value as { kind?: unknown; revision?: unknown } | null;
  if (typeof record !== "object" || record === null)
    throw new Error(`${what} must be { kind: "branch" | "uncommitted" | "revision" }`);
  if (record.kind === "branch" || record.kind === "uncommitted")
    return { kind: record.kind };
  if (record.kind === "revision") {
    if (typeof record.revision !== "string")
      throw new Error(`${what}.revision must be a string`);
    return { kind: "revision", revision: record.revision };
  }
  throw new Error(`${what}.kind must be branch, uncommitted or revision`);
}

/** The same scope: the followed one is compared with the one asked about. */
export function sameScope(a: Scope, b: Scope): boolean {
  return JSON.stringify(scopeArgs(a)) === JSON.stringify(scopeArgs(b));
}
