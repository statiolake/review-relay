// The extension uses DevHub through `@devhub/api` alone (the design's
// purity test): no `electron`, nothing of DevHub's `main/` or `model/`,
// no other package. Node's own modules are a machine part's to use; the
// `ui` part is a Worker with no Node and no `std/watch`.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

const SPECIFIER = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/gu;

describe("devhub/src", () => {
  it("imports only @devhub/api, its std, Node and itself", () => {
    const foreign: string[] = [];
    for (const file of sources(SRC)) {
      for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        const specifier = match[1]!;
        if (
          specifier === "@devhub/api" ||
          /^@devhub\/api\/std\/[a-z]+$/u.test(specifier) ||
          specifier.startsWith("node:") ||
          (specifier.startsWith(".") &&
            !relative(SRC, resolve(dirname(file), specifier)).startsWith(".."))
        ) {
          continue;
        }
        foreign.push(`${relative(SRC, file)}: ${specifier}`);
      }
    }
    expect(sources(SRC).length).toBeGreaterThan(0);
    expect(foreign).toEqual([]);
  });

  it("keeps the ui part to what a Worker has: no Node, no std/watch, of the machine part only the protocol", () => {
    const UI = join(SRC, "ui");
    const refused: string[] = [];
    for (const file of sources(UI)) {
      for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        const specifier = match[1]!;
        const local = specifier.startsWith(".") ? resolve(dirname(file), specifier) : undefined;
        if (
          specifier.startsWith("node:") ||
          specifier === "@devhub/api/std/watch" ||
          (local !== undefined &&
            relative(UI, local).startsWith("..") &&
            local !== join(SRC, "machine", "protocol.js"))
        ) {
          refused.push(`${relative(SRC, file)}: ${specifier}`);
        }
      }
    }
    expect(sources(UI).length).toBeGreaterThan(0);
    expect(refused).toEqual([]);
  });
});
