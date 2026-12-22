/**
 * A scope as the core's diff arguments (`scope=` of every request about
 * files; `workspace.WithScope`).
 */
import type { Scope } from "./protocol.js";

export function scopeArgs(scope: Scope): string[] {
  return scope.kind === "branch" ? ["--branch"] : ["HEAD"];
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
  const record = value as { kind?: unknown } | null;
  if (typeof record !== "object" || record === null)
    throw new Error(`${what} must be { kind: "branch" | "uncommitted" }`);
  if (record.kind === "branch" || record.kind === "uncommitted")
    return { kind: record.kind };
  throw new Error(`${what}.kind must be branch or uncommitted`);
}

/** The same scope: the followed one is compared with the one asked about. */
export function sameScope(a: Scope, b: Scope): boolean {
  return a.kind === b.kind;
}
