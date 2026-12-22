// The review's web frame (`page/`, `src/view/`) in a real Chrome: how it is
// laid out at each width, the code's rows, comments written, kept and sent,
// and the keys. The part is played by a fake `devhub`, which answers as
// `src/ui/review.ts` does; DevHub's parts, which DevHub alone serves, by
// their few rules the page's layout stands on. Needs Google Chrome
// (Playwright's `chrome` channel), or the browser `CHROME` names.
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FilesTold, Hello, Kept, Snapshot } from "../src/ui/frame.js";

const ROOT = join(import.meta.dirname, "..");
const ORIGIN = "http://frame.test";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

const PARTS_CSS = `
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  :root { --dh-space-1: 4px; --dh-space-2: 8px; --dh-space-3: 12px; --dh-space-4: 16px; --dh-space-6: 24px; --dh-space-8: 32px;
    --dh-inset: 8px; --dh-gutter: 16px; --dh-row-height: 28px; --dh-strip-height: 36px; --dh-handle-span: 174px; --dh-measure: 720px;
    --dh-float-width: 440px; --dh-float-page-height: 480px; --dh-leading: 20px; --dh-text-body: 13px; --dh-text-small: 12px; --dh-hairline: 1px;
    --dh-code-size: 13px; --dh-leading-code: 1.4; --dh-font-mono: monospace; --dh-font-ui: sans-serif; --dh-motion-travel: 0; --dh-motion-base: 0s; }
  [hidden] { display: none !important; }
  .dh-row { display: flex; align-items: center; min-height: 28px; }
  .dh-float[popover] { position: fixed; }`;

function lines(count: number, added: number[]) {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return added.includes(n) ? { k: "+", n, t: `added ${String(n)}` } : { k: " ", o: n, n, t: `line ${String(n)}` };
  });
}

const comment = (id: number, over: object) => ({
  id, path: "src/a.ts", side: "new", start: 3, end: 3, quote: "+added 3", body: `c${String(id)}`, kind: "comment", state: "pending", ...over,
});

const FIXTURE = {
  files: [
    { path: "src/a.ts", status: "M", hash: "a", added: 1, deleted: 0 },
    { path: "src/b.ts", status: "M", hash: "b", added: 1, deleted: 0 },
    { path: "src/new.ts", status: "A", hash: "n", added: 4000, deleted: 0 },
  ] as object[],
  views: {
    "src/a.ts": { path: "src/a.ts", status: "M", changed: true, hash: "a", lines: lines(40, [3, 30]), version: "a1" },
    "src/b.ts": { path: "src/b.ts", status: "M", changed: true, hash: "b", lines: lines(40, [5]), version: "b1" },
    "src/new.ts": { path: "src/new.ts", status: "A", changed: true, hash: "n", lines: Array.from({ length: 4000 }, (_, i) => ({ k: "+", n: i + 1, t: `new ${String(i + 1)} ${"x".repeat(i === 9 ? 900 : 0)}` })), version: "n1" },
  } as Record<string, object>,
  comments: [] as object[],
  located: {} as Record<string, object>,
  drafts: [] as object[],
  place: null as Kept | null,
  agent: { id: "a1", name: "Agent 1", link: "devhub:agent/a1" } as object | null,
  others: [] as object[],
  /** The sentence `op` is refused with. */
  refuse: {} as Record<string, string>,
};
type Fixture = typeof FIXTURE;

interface Played {
  readonly requests: { op: string; args: Record<string, unknown> }[];
  readonly refuse: Record<string, string>;
  tell(message: unknown): void;
  files(files: object[]): void;
}

/** DevHub's frame script and the `ui` part, played in the page. */
function fakeDevhub(fixture: Fixture) {
  const heard: ((message: unknown) => void)[] = [];
  const requests: { op: string; args: Record<string, unknown> }[] = [];
  const refuse = { ...fixture.refuse };
  let { files, comments } = fixture;
  let nextId = 100;
  const toggles: Record<string, unknown> = { list: "tree", sinceViewed: true, onlyUnviewed: false, mode: "review", layout: "split", wrap: false };
  const tell = (message: unknown): void => heard.forEach((fn) => fn(message));
  const snapshot = () => ({
    root: "/work", scope: { kind: "branch" }, ...toggles, comments, elements: [], picked: null, agents: [...(fixture.agent === null ? [] : [fixture.agent]), ...fixture.others], agent: fixture.agent,
  }) as unknown as Snapshot;
  const answer = () => ({
    files: { operation: "", listing: "l1", files, reviewed: {}, diff: { args: ["main..."], base: { name: "main", commit: "0123456789abcdef", by: "nearest" } } },
    error: null, located: fixture.located,
  });
  const told = () => tell({ type: "files", scope: { kind: "branch" }, ...answer() } as unknown as FilesTold);
  const does: Record<string, (args: Record<string, unknown>) => unknown> = {
    hello: () => ({ snapshot: snapshot(), ...answer(), writing: { drafts: fixture.drafts, summary: "" }, place: fixture.place }) as unknown as Hello,
    view: ({ path }) => fixture.views[path as string],
    colours: () => null,
    set: ({ name, value }) => {
      toggles[name as string] = value;
      tell({ type: "snapshot", snapshot: snapshot() });
    },
    mark: ({ files: marked }) => {
      const hashes = new Map((marked as { path: string; hash: string }[]).map((one) => [one.path, one.hash]));
      files = files.map((one) => (hashes.has((one as { path: string }).path) ? { ...one, viewed: hashes.get((one as { path: string }).path) ? "viewed" : undefined } : one));
      told();
    },
    comment: (args) => {
      comments = [...comments, { ...args, id: nextId++, state: "pending" }];
      tell({ type: "snapshot", snapshot: snapshot() });
    },
    delete: ({ id }) => {
      comments = comments.filter((one) => (one as { id: number }).id !== id);
      tell({ type: "snapshot", snapshot: snapshot() });
    },
    submit: () => {
      comments = comments.map((one) => ({ ...one, state: "sent", sentAt: 1 }));
      tell({ type: "snapshot", snapshot: snapshot() });
      return "Agent 1";
    },
    revisions: () => [{ name: "v1", kind: "tag", commit: "abcdef0123", subject: "first" }],
  };
  Object.assign(window, {
    __played: {
      requests, refuse, tell,
      files: (next: object[]) => {
        files = next;
        told();
      },
    } satisfies Played,
    devhub: {
      post({ id, op, args }: { id: number; op: string; args: Record<string, unknown> }) {
        requests.push({ op, args });
        setTimeout(() => {
          if (refuse[op] !== undefined) tell({ type: "response", id, error: refuse[op] });
          else tell({ type: "response", id, value: does[op]?.(args) ?? null });
        });
      },
      onMessage: (fn: (message: unknown) => void) => heard.push(fn),
    },
  });
}

let browser: Browser;
let script: string;

beforeAll(async () => {
  const bundled = await build({
    entryPoints: [join(ROOT, "src", "view", "main.ts")], bundle: true, write: false, format: "esm", target: "es2023", external: ["/.devhub/*"],
  });
  script = bundled.outputFiles[0]!.text;
  const executablePath = process.env.CHROME;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});

afterAll(async () => {
  await browser?.close();
});

const errors = new WeakMap<Page, string[]>();

async function open(width: number, fixture: Partial<Fixture> = {}, drawn = "#page"): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
  const thrown: string[] = [];
  errors.set(page, thrown);
  page.on("pageerror", (error) => thrown.push(error.message));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    const played: Record<string, string> = {
      "page.js": script, ".devhub/parts.css": PARTS_CSS, ".devhub/parts.js": "export const arrive = () => undefined, leave = () => undefined;",
    };
    await route.fulfill({ body: played[path] ?? (await readFile(join(ROOT, "page", path))), contentType: TYPES[extname(path)] ?? "application/octet-stream" });
  });
  await page.addInitScript(fakeDevhub, { ...FIXTURE, ...fixture });
  await page.goto(`${ORIGIN}/index.html`);
  await page.locator(drawn).waitFor();
  return page;
}

const played = <T>(page: Page, what: (played: Played) => T): Promise<T> =>
  page.evaluate(`(${what.toString()})(window.__played)`) as Promise<T>;
const asked = async (page: Page, op: string) => (await played(page, (p) => p.requests)).filter((one) => one.op === op).map((one) => one.args);
const line = (page: Page, text: string) => page.locator("#code .line", { hasText: new RegExp(`${text}$`, "u") });

async function done(page: Page): Promise<void> {
  expect(errors.get(page)).toEqual([]);
  await page.close();
}

describe("the page's width", () => {
  it("has the files, the code and the comments beside each other when it is wide", async () => {
    const page = await open(1400);
    await line(page, "added 3").waitFor();
    for (const id of ["#files", "#code", "#comments"]) expect(await page.locator(id).isVisible()).toBe(true);
    expect(await page.locator("#foot").isVisible()).toBe(false);
    await done(page);
  });

  it("has the files or the file when it is narrow, with nothing past its edge down to 280 px", async () => {
    const page = await open(280);
    await page.locator(".file", { hasText: "b.ts" }).click();
    await line(page, "added 5").waitFor();
    expect(await page.locator("#files").isVisible()).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(280);
    const past = await page.evaluate(() => [...document.querySelectorAll("button")].filter((one) => one.checkVisibility() && one.getBoundingClientRect().right > 280).map((one) => one.title));
    expect(past).toEqual([]);
    await page.locator("[data-do=back]").click();
    expect(await page.locator("#files").isVisible()).toBe(true);
    await done(page);
  });
});

describe("the code", () => {
  it("has only the lines in sight in the document, one column for a new file, and scrolls the code alone sideways", async () => {
    const page = await open(1400);
    await page.locator(".file", { hasText: "new.ts" }).click();
    await line(page, "new 1 ").waitFor();
    expect(await page.locator("#code .line").count()).toBeLessThan(120);
    expect(await page.locator("#code-body").getAttribute("data-layout")).toBe("plain");
    const number = page.locator("#code .num").first();
    const before = await number.boundingBox();
    await page.locator("#code").evaluate((one) => (one.scrollLeft = 300));
    await expect.poll(async () => (await page.locator("#code .text").first().boundingBox())!.x).toBeLessThan(before!.x);
    expect((await number.boundingBox())!.x).toBe(before!.x);
    await page.keyboard.press("G");
    await line(page, "new 4000 ").waitFor();
    await done(page);
  });

  it("shows the lines of a fold, and goes between changes", async () => {
    const page = await open(1000);
    await line(page, "added 3").waitFor();
    expect(await line(page, "line 15").count()).toBe(0);
    await page.keyboard.press("]");
    await expect.poll(() => page.locator(".line[data-cursor]").textContent()).toContain("added 30");
    await page.locator(".fold button").first().click();
    await line(page, "line 15").waitFor();
    await done(page);
  });

  it("offers a file that changed while it was read, and does not swap it", async () => {
    const page = await open(1400);
    await line(page, "added 3").waitFor();
    await played(page, (p) => p.files([{ path: "src/a.ts", status: "M", hash: "a2", added: 2, deleted: 0 }]));
    await page.locator("#news").waitFor();
    expect((await asked(page, "view")).filter((one) => one.path === "src/a.ts")).toHaveLength(1);
    await page.locator("[data-do=see]").click();
    await expect.poll(() => page.locator("#news").isVisible()).toBe(false);
    await done(page);
  });
});

describe("a comment", () => {
  it("is written under its line, kept when it is left, and drawn as added at once", async () => {
    const page = await open(1400);
    await line(page, "added 3").waitFor();
    await page.locator(".num[data-line='3']").click();
    await page.keyboard.type("名前を変える");
    await page.keyboard.press("Escape");
    expect(await page.locator("#code .thread").textContent()).toContain("名前を変える");
    await page.locator("#code [data-do=resume]").click();
    await page.keyboard.press("Control+Enter");
    await expect.poll(() => asked(page, "comment")).toMatchObject([{ path: "src/a.ts", side: "new", start: 3, end: 3, body: "名前を変える" }]);
    await page.locator("[data-comment] .thread-body").waitFor();
    expect(await page.locator("#comments [data-do=submit]").textContent()).toContain("送信 (1)");
    await done(page);
  });

  it("is on the lines drawn over with the mouse", async () => {
    const page = await open(1400);
    await line(page, "added 3").waitFor();
    const from = (await page.locator(".num[data-line='2']").boundingBox())!;
    const to = (await page.locator(".num[data-line='5']").boundingBox())!;
    await page.mouse.move(from.x + 5, from.y + 5);
    await page.mouse.down();
    await page.mouse.move(to.x + 5, to.y + 5, { steps: 4 });
    await page.mouse.up();
    expect(await page.locator(".composer .dh-caption").textContent()).toContain("2–5 行");
    await done(page);
  });

  it("whose words are refused is back where it was written", async () => {
    const page = await open(1400, { refuse: { comment: "書けませんでした。" } });
    await line(page, "added 3").waitFor();
    await page.keyboard.press("a");
    await page.keyboard.type("残る");
    await page.keyboard.press("Control+Enter");
    await expect.poll(() => asked(page, "say")).toEqual([{ level: "error", text: "書けませんでした。" }]);
    expect(await page.locator("#code .thread .preview").textContent()).toBe("残る");
    await done(page);
  });

  it("is drawn at the lines it is on now, and says when they changed", async () => {
    const page = await open(1400, { comments: [comment(1, {})], located: { 1: { start: 30, end: 30, outdated: true } } });
    await page.keyboard.press("Control+n");
    await expect.poll(() => page.locator(".line[data-cursor]").textContent()).toContain("added 30");
    expect(await page.locator("[data-comment='1'] .dh-flag").textContent()).toBe("行が変わりました");
    await done(page);
  });

  it("is deleted once the person says so", async () => {
    const page = await open(1400, { comments: [comment(1, {})] });
    await page.locator("#code [data-do=deleteComment]").click();
    await page.keyboard.press("Enter");
    expect(await asked(page, "delete")).toEqual([]);
    await page.locator("#code [data-do=deleteComment]").click();
    await page.locator("#dialog [data-kind=destructive]").click();
    await expect.poll(() => asked(page, "delete")).toEqual([{ id: 1 }]);
    await done(page);
  });
});

describe("sending", () => {
  it("says what goes and to whom, and goes with the overall comment", async () => {
    const page = await open(400, { comments: [comment(1, { body: "これを直す" })] });
    await page.keyboard.press("S");
    expect(await page.locator("#send-list").textContent()).toContain("これを直す");
    expect(await page.locator("#send-to").textContent()).toContain("Agent 1");
    await page.keyboard.type("全体");
    await page.keyboard.press("Control+Enter");
    await expect.poll(() => asked(page, "submit")).toEqual([{ summary: "全体" }]);
    await expect.poll(() => page.locator("#dialog").isVisible()).toBe(false);
    await done(page);
  });

  it("refused, says why in the dialog and keeps everything", async () => {
    const page = await open(1400, { comments: [comment(1, {})], refuse: { submit: "Agent が閉じています。" } });
    await page.keyboard.press("S");
    await page.keyboard.type("全体");
    await page.keyboard.press("Control+Enter");
    await page.locator("#send-to [role=alert]").waitFor();
    expect(await page.locator("#send-to [role=alert]").textContent()).toBe("Agent が閉じています。");
    expect(await page.locator("#summary").inputValue()).toBe("全体");
    await done(page);
  });

  it("with Agents and none chosen, asks which over the dialog", async () => {
    const page = await open(1400, { comments: [comment(1, {})], agent: null, others: [{ id: "a1", name: "Agent 1", link: null }, { id: "a2", name: "Agent 2", link: null }] });
    await page.keyboard.press("S");
    await page.keyboard.press("Control+Enter");
    await page.locator("#agents").getByText("Agent 2").click();
    await expect.poll(() => asked(page, "chooseAgent")).toEqual([{ id: "a2" }]);
    expect(await asked(page, "submit")).toEqual([]);
    await done(page);
  });

  it("with no Agent, says to start one", async () => {
    const page = await open(1400, { comments: [comment(1, {})], agent: null });
    await page.keyboard.press("S");
    expect(await page.locator("#send-to").textContent()).toContain("Agent を起動してください");
    expect(await page.locator("#send-answers [data-do=send]").isDisabled()).toBe(true);
    await done(page);
  });
});

describe("the comments", () => {
  it("leave the most of the page to the code, and are listed by what is chosen", async () => {
    const page = await open(1176, { comments: [comment(1, { body: "これから" }), comment(2, { body: "もう", state: "sent", sentAt: 1 })] });
    const wide = async (id: string): Promise<number> => (await page.locator(id).boundingBox())!.width;
    expect(await wide("#comments")).toBe(240);
    expect(await wide("#file")).toBeGreaterThan(680);
    const list = page.locator("#threads");
    expect(await list.textContent()).toContain("もう");
    await page.locator("[popovertarget=comments-filter]").click();
    await page.locator("#comments-filter").getByText("保留中").click();
    await expect.poll(() => list.textContent()).not.toContain("もう");
    expect(await page.locator("#comments-bar").textContent()).toContain("保留中 1");
    await done(page);
  });
});

describe("the keys", () => {
  it("are back in the words being written when the page has them again", async () => {
    const page = await open(1400);
    await line(page, "added 3").waitFor();
    await page.keyboard.press("a");
    await page.keyboard.type("一");
    // As a frame that is not shown loses them.
    await page.evaluate(() => {
      (document.activeElement as HTMLElement).blur();
      window.dispatchEvent(new Event("focus"));
    });
    await page.keyboard.type("二");
    expect(await page.locator(".composer textarea").inputValue()).toBe("一二");
    await done(page);
  });
});

describe("the list of files", () => {
  it("marks a file and goes to the next, and a whole folder by its box", async () => {
    const page = await open(1400);
    await line(page, "added 3").waitFor();
    await page.keyboard.press("v");
    await line(page, "added 5").waitFor();
    expect(await asked(page, "mark")).toMatchObject([{ files: [{ path: "src/a.ts", hash: "a" }] }]);
    await page.locator(".file[aria-expanded] .mark").click();
    await expect.poll(() => page.locator("#files-tools").textContent()).toContain("すべて確認済み");
    await done(page);
  });

  it("is moved in by the arrows, folders closed and opened", async () => {
    const page = await open(1400);
    await page.locator(".file", { hasText: "a.ts" }).focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => page.locator(".file").count()).toBe(1);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => page.locator(".file").count()).toBe(4);
    await done(page);
  });

  it("is searched by some letters", async () => {
    const page = await open(1400);
    await page.keyboard.press("Control+e");
    await page.keyboard.type("new");
    await expect.poll(() => page.locator("#chooser-list [role=option]").count()).toBe(1);
    await page.locator("#chooser-list [role=option]").click();
    await line(page, "new 1 ").waitFor();
    await done(page);
  });
});

describe("what the page starts from", () => {
  it("is where the person left, with the words that were being written", async () => {
    const page = await open(1400, {
      drafts: [{ place: { kind: "lines", path: "src/b.ts", side: "new", start: 5, end: 5, ask: "comment" }, text: "途中" }],
      place: { path: "src/b.ts", level: "file", left: [], closed: [], filter: "all", column: false, list: true, filesWidth: 240, commentsWidth: 300 },
    });
    await line(page, "added 5").waitFor();
    expect(await page.locator("#code .preview").textContent()).toBe("途中");
    expect(await page.locator("#comments").isVisible()).toBe(false);
    await done(page);
  });

  it("says why the review could not be read, and reads it again", async () => {
    const page = await open(1400, { refuse: { hello: "storage.json を読めません。" } }, "#starting dh-failure");
    expect(await page.locator("#starting dh-failure").getAttribute("message")).toBe("storage.json を読めません。");
    await played(page, (p) => delete p.refuse.hello);
    await page.locator("#again").click();
    await line(page, "added 3").waitFor();
    await done(page);
  });
});
