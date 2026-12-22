/**
 * The viewed marks DevHub's built-in レビュー tab kept, handed over once
 * (DevHub's `docs/review.md`, "From the Review tab"). DevHub converts its
 * `review.json` into this Workspace's storage: the state under `review`
 * (`state.ts`), and the marks under `devhub-import`, per diff, each path's
 * snapshot blob in the repository (kept by `ref` from `git gc`) or `-`.
 *
 * At the part's start, each diff's marks go to the core's import, which
 * copies the snapshots' content; `diffs` is then written back holding
 * only those to try again. DevHub deletes `ref` and the key once `diffs` is
 * empty. A loader's work: nothing else reads this key.
 *
 * - A path whose blob git no longer has is skipped by the core, and logged.
 * - A diff of a revision, which no review is of, and one the core refuses (a
 *   4xx) are dropped, and logged with its marks: reading again would not mend it.
 * - Anything else (the core not answering, a 5xx) keeps the diff for the
 *   next start, logged.
 */
import type { Json, Log, Storage } from "@devhub/api";
import { CoreError } from "./core.js";
import type { ImportAnswer, Scope } from "./protocol.js";
import { parseScope } from "./scope.js";

export const IMPORT_KEY = "devhub-import";

interface ImportDiff {
  readonly scope: Scope;
  readonly marks: Readonly<Record<string, string>>;
}

interface Import {
  readonly version: 1;
  readonly ref: string;
  readonly diffs: readonly ImportDiff[];
}

function parseImport(value: unknown, log: Log): Import {
  const given = value as { version?: unknown; ref?: unknown; diffs?: unknown } | null;
  if (
    typeof given !== "object" ||
    given === null ||
    given.version !== 1 ||
    typeof given.ref !== "string" ||
    !Array.isArray(given.diffs)
  )
    throw new Error(`${IMPORT_KEY} is not { version: 1, ref, diffs }: ${JSON.stringify(value)}`);
  const diffs = given.diffs.flatMap((diff: unknown, index) => {
    const one = diff as { scope?: unknown; marks?: unknown } | null;
    const kind = (one?.scope as { kind?: unknown } | null | undefined)?.kind;
    if (kind === "revision") {
      log.error(`DevHub's viewed marks of ${JSON.stringify(one!.scope)} are dropped, as no review is of a revision: ${JSON.stringify(one!.marks)}`);
      return [];
    }
    const marks = one?.marks;
    if (
      typeof marks !== "object" ||
      marks === null ||
      Array.isArray(marks) ||
      Object.values(marks).some((blob) => typeof blob !== "string")
    )
      throw new Error(`${IMPORT_KEY}.diffs[${String(index)}].marks must be { path: blob }`);
    return [{
      scope: parseScope(one?.scope, `${IMPORT_KEY}.diffs[${String(index)}].scope`),
      marks: marks as Record<string, string>,
    }];
  });
  return { version: 1, ref: given.ref, diffs };
}

export interface ImportPorts {
  readonly storage: Pick<Storage, "get" | "set">;
  /** The core's import of one diff's marks (`importMarks`). */
  importMarks(scope: Scope, marks: Readonly<Record<string, string>>): Promise<ImportAnswer>;
  readonly log: Log;
}

/** Hands DevHub's marks to the core; whether any were imported. */
export async function importFromDevHub(ports: ImportPorts): Promise<boolean> {
  const kept = await ports.storage.get(IMPORT_KEY);
  if (kept === undefined) return false;
  const given = parseImport(kept, ports.log);
  if (given.diffs.length === 0) return false;
  const again: ImportDiff[] = [];
  let imported = false;
  for (const diff of given.diffs) {
    const which = JSON.stringify(diff.scope);
    try {
      const answer = await ports.importMarks(diff.scope, diff.marks);
      imported ||= answer.imported > 0;
      ports.log.info(
        `DevHub's viewed marks of ${which}: ${String(answer.imported)} imported`,
      );
      for (const skip of answer.skipped)
        ports.log.error(
          `DevHub's viewed mark of ${skip.path} in ${which} is dropped: ${skip.error}`,
        );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CoreError && error.status >= 400 && error.status < 500) {
        ports.log.error(
          `DevHub's viewed marks of ${which} are dropped, as the core refuses the diff (${message}): ${JSON.stringify(diff.marks)}`,
        );
      } else {
        again.push(diff);
        ports.log.error(
          `DevHub's viewed marks of ${which} are not imported yet (${message}); tried again at the next start`,
        );
      }
    }
  }
  await ports.storage.set(IMPORT_KEY, { ...given, diffs: again } as unknown as Json);
  return imported;
}
