// The extension uses DevHub through `@devhub/api` and, in its page, the parts
// DevHub serves a frame (`/.devhub/parts.js`) alone: no `electron`, nothing of
// DevHub's `main/` or `model/`, no other package but the viewer's own copy of
// highlight.js. Node's own modules are a machine part's to use; the `ui`
// part is a Worker with no Node and no `std/watch`.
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

/** What one module alone imports: the page's DevHub parts, and the colours' highlight.js. */
const FROM_OUTSIDE = new Map([
  ["/.devhub/parts.js", "view/"],
  ["highlight.js", "ui/colours.ts"],
]);
const allowedIn = (file: string, specifier: string): boolean => {
  const where = FROM_OUTSIDE.get(specifier);
  return where !== undefined && relative(SRC, file).startsWith(where);
};

describe("devhub/src", () => {
  it("imports only @devhub/api, its std, Node, what the page and the colours need, and itself", () => {
    const foreign: string[] = [];
    for (const file of sources(SRC)) {
      for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        const specifier = match[1]!;
        if (
          specifier === "@devhub/api" ||
          /^@devhub\/api\/std\/[a-z]+$/u.test(specifier) ||
          specifier.startsWith("node:") ||
          allowedIn(file, specifier) ||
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

  it("keeps the page's model to its own, the frame's protocol and the core's: no Node, no DevHub, no DOM", () => {
    const PAGE = join(SRC, "page");
    const allowed = ["machine/protocol.js", "machine/sentences.js", "ui/frame.js", "ui/lines.js"].map((one) => join(SRC, one));
    const refused: string[] = [];
    for (const file of sources(PAGE)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(SPECIFIER)) {
        const specifier = match[1]!;
        const local = specifier.startsWith(".") ? resolve(dirname(file), specifier) : undefined;
        if (local === undefined ? specifier !== "@devhub/api" : relative(PAGE, local).startsWith("..") && !allowed.includes(local)) {
          refused.push(`${relative(SRC, file)}: ${specifier}`);
        }
      }
      if (/\b(?:document|window|devhub)\./u.test(source)) refused.push(`${relative(SRC, file)}: the page's globals`);
    }
    expect(sources(PAGE).length).toBeGreaterThan(0);
    expect(refused).toEqual([]);
  });

  it("has the page drawn with DevHub's tokens alone: no colour of its own", () => {
    const own: string[] = [];
    const style = readFileSync(join(SRC, "..", "page", "style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const match of style.matchAll(/#[0-9a-f]{3,8}\b(?=[^{}]*[;}])|\b(?:rgba?|hsla?|oklch|oklab)\([^)]*\)/giu)) own.push(match[0]);
    expect(own).toEqual([]);
  });

  it("keeps the page's drawing in the browser: no Node, no part's own code but what both sides say", () => {
    const VIEW = join(SRC, "view");
    const refused: string[] = [];
    for (const file of sources(VIEW)) {
      for (const match of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        const specifier = match[1]!;
        const local = specifier.startsWith(".") ? relative(SRC, resolve(dirname(file), specifier)) : undefined;
        const fine =
          local === undefined
            ? specifier === "@devhub/api" || specifier === "/.devhub/parts.js"
            : /^(?:view|page)\//u.test(local) || local === "machine/protocol.js" || local === "ui/frame.js";
        if (!fine) refused.push(`${relative(SRC, file)}: ${specifier}`);
      }
    }
    expect(sources(VIEW).length).toBeGreaterThan(0);
    expect(refused).toEqual([]);
  });
});
