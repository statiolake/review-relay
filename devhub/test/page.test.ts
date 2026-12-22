// The review's web frame (`page/`) drawn by a real Chrome: its layout at a
// wide page and a narrow one (DevHub's side page), the comments' popover of a
// narrow page, replies, and the Agent's pill. The part is played by a fake
// `devhub` (DevHub's frame script gives `post` / `onMessage`; here they answer
// as `src/ui/review.ts` does). Needs Google Chrome (Playwright's `chrome`
// channel), or the browser `CHROME` names.
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { build } from "esbuild";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PAGE = join(import.meta.dirname, "..", "page");
const HIGHLIGHT = join(import.meta.dirname, "..", "..", "internal", "viewer", "assets", "highlight");
const ORIGIN = "http://frame.test";
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

const NARROW = { width: 700, height: 800 };
const WIDE = { width: 1400, height: 800 };

function lines(count: number, added: number[]) {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return added.includes(n) ? { k: "+", n, t: `added ${n}` } : { k: " ", o: n, n, t: `line ${n}` };
  });
}

const FIXTURE = {
  /** How long the part takes to answer (ms); what a request changed is told just before. */
  answerAfter: 0,
  files: {
    operation: "",
    listing: "l1",
    files: [
      { path: "src/a.ts", status: "M", hash: "a", added: 1, deleted: 0 },
      { path: "src/b.ts", status: "M", hash: "b", added: 1, deleted: 0 },
    ],
    reviewed: {},
    diff: { args: ["main..."], base: { name: "main", commit: "0123456789abcdef", by: "nearest" } as Record<string, unknown> },
  },
  views: {
    "src/a.ts": { path: "src/a.ts", status: "M", changed: true, hash: "a", lines: lines(30, [3]), version: "a1" },
    "src/b.ts": { path: "src/b.ts", status: "M", changed: true, hash: "b", lines: lines(30, [5]), version: "b1" },
  },
  comments: [
    { id: 1, path: "src/a.ts", side: "new", start: 3, end: 3, quote: "added 3", body: "名前を変える", kind: "comment", state: "pending" },
    { id: 2, path: "src/b.ts", side: "new", start: 5, end: 5, quote: "added 5", body: "これは要る?", kind: "question", state: "sent", sentAt: 1_700_000_000_000 },
    { id: 3, path: "src/a.ts", side: "new", start: 20, end: 21, quote: "line 20", body: "まとめる", kind: "comment", state: "pending" },
  ],
  agent: { id: "agent-1", name: "Claude 1", link: "devhub:agent/agent-1" as string | null },
  /** The Workspace's Agents, to choose the one a send goes to from. */
  agents: [{ id: "agent-1", name: "Claude 1" }] as { id: string; name: string }[],
  /** How many times `hello` is refused (the review could not be read) before it is answered. */
  helloRefusals: 0,
  /** The element the part keeps as picked when the page loads (the snapshot's `picked`). */
  picked: null as unknown,
  /** What the part kept of a frame before this one. */
  drafts: [] as unknown[],
  theme: {
    kind: "light",
    roles: { added: "#1a7f37", removed: "#cf222e", changed: "#9a6700", warning: "#9a6700", error: "#cf222e", info: "#0969da", accent: "#0969da" },
    font: { family: "monospace", size: 13 },
  },
};

type Fixture = typeof FIXTURE;

/** DevHub's frame script and the `ui` part, played in the page. */
function fakeDevhub(fixture: Fixture) {
  // The palette's anchors, as the frame script gives them (once there is a document).
  document.addEventListener("DOMContentLoaded", () => {
    const root = document.documentElement.style;
    for (const [name, value] of Object.entries({ surface: "#ffffff", primary: "#1f2328", accent: "#0969da", "accent-ink": "#ffffff" })) {
      root.setProperty(`--devhub-${name}`, value);
    }
  });
  const listeners: ((message: unknown) => void)[] = [];
  const w = window as unknown as Record<string, unknown>;
  const requests: { op: string; args: Record<string, unknown> }[] = [];
  let comments = [...fixture.comments] as Record<string, unknown>[];
  let elements: Record<string, unknown>[] = [];
  // What the person will pick in DevHub's browser, and what the part keeps of it.
  let picked: unknown = null;
  let kept: unknown = fixture.picked;
  let agent: Fixture["agent"] | null = fixture.agent;
  let agents = fixture.agents;
  let helloRefusals = fixture.helloRefusals;
  let nextId = 10;
  let scope: Record<string, unknown> = { kind: "branch" };
  const toggles: Record<string, unknown> = { list: "tree", sinceViewed: false, onlyUnviewed: false, mode: "review", layout: "split" };
  let viewed: Record<string, string> = {};
  const files = () => ({ ...fixture.files, files: fixture.files.files.map((one) => (viewed[one.path] ? { ...one, viewed: "viewed" } : one)) });
  let recent: unknown[] = [];
  const snapshot = () => ({
    root: "/work", scope, recent, ...toggles, comments, elements, picked: kept, summary: "", drafts: fixture.drafts, agents, agent,
  });
  const tell = (message: unknown) => setTimeout(() => { for (const fn of listeners) fn(message); }, fixture.answerAfter);
  // DevHub's frame script says over the frame what the page leaves
  // unhandled: an error event or a rejection no listener `preventDefault`ed,
  // once every listener has had it.
  const unhandled: string[] = [];
  for (const type of ["error", "unhandledrejection"]) {
    window.addEventListener(type, (event) => setTimeout(() => { if (!event.defaultPrevented) unhandled.push(type); }));
  }
  let refusal: string | null = null;
  w.__unhandled = unhandled;
  w.__refuse = (sentence: string) => { refusal = sentence; };
  w.__tell = tell;
  w.__requests = requests;
  w.__pick = (element: unknown) => { picked = element; };
  w.__keep = (element: unknown) => { kept = element; tell({ type: "snapshot", snapshot: snapshot() }); };
  w.__setAgent = (next: Fixture["agent"] | null) => { agent = next; tell({ type: "snapshot", snapshot: snapshot() }); };
  w.__setAgents = (next: Fixture["agents"], chosen: Fixture["agent"] | null) => {
    agents = next;
    agent = chosen;
    tell({ type: "snapshot", snapshot: snapshot() });
  };
  w.devhub = {
    post(message: { id: number; op: string; args: Record<string, unknown> }) {
      requests.push({ op: message.op, args: message.args });
      let value: unknown = null;
      switch (message.op) {
        case "hello":
          if (helloRefusals > 0) {
            helloRefusals -= 1;
            refusal = "storage.json cannot be read";
            break;
          }
          value = { snapshot: snapshot(), files: files(), error: null, theme: fixture.theme };
          break;
        case "chooseAgent": {
          const chosen = agents.find((one) => one.id === message.args.id);
          if (chosen) agent = { ...chosen, link: `devhub:agent/${chosen.id}` };
          tell({ type: "snapshot", snapshot: snapshot() });
          break;
        }
        case "view":
          value = (fixture.views as Record<string, unknown>)[message.args.path as string];
          break;
        case "comment": {
          if (refusal !== null) break;
          comments = [...comments, { ...message.args, id: nextId++, state: "pending" }];
          tell({ type: "snapshot", snapshot: snapshot() });
          break;
        }
        case "set":
          if (refusal !== null) break;
          toggles[message.args.name as string] = message.args.value;
          tell({ type: "snapshot", snapshot: snapshot() });
          break;
        case "mark":
          if (refusal !== null) break;
          for (const { path, hash } of message.args.files as { path: string; hash: string }[]) viewed = { ...viewed, [path]: hash };
          tell({ type: "files", scope, files: files(), error: null });
          break;
        case "delete":
          comments = comments.filter((one) => one.id !== message.args.id);
          tell({ type: "snapshot", snapshot: snapshot() });
          break;
        case "pickElement":
          value = picked;
          if (picked !== null) {
            kept = picked;
            tell({ type: "snapshot", snapshot: snapshot() });
          }
          break;
        case "dropPicked":
          kept = null;
          tell({ type: "snapshot", snapshot: snapshot() });
          break;
        case "elementComment": {
          const { element, body } = message.args;
          kept = null;
          elements = [...elements, { id: nextId++, element, body, state: "pending" }];
          tell({ type: "snapshot", snapshot: snapshot() });
          break;
        }
        case "revision":
          if (message.args.revision === "nowhere") {
            refusal = "「nowhere」とは比べられません";
            break;
          }
          scope = { kind: "revision", revision: message.args.revision };
          recent = [message.args.revision];
          tell({ type: "snapshot", snapshot: snapshot() });
          tell({ type: "files", scope, files: files(), error: null });
          break;
        case "submit":
          value = agent?.name ?? null;
          break;
      }
      if (refusal !== null) {
        tell({ type: "response", id: message.id, error: refusal });
        refusal = null;
        return;
      }
      tell({ type: "response", id: message.id, value });
    },
    onMessage(fn: (message: unknown) => void) {
      listeners.push(fn);
    },
  };
}

let browser: Browser;
/** The page's model (src/page/), bundled as it is packed. */
let model: string;

/** A file of the page, as the extension has it packed. */
async function served(path: string): Promise<{ body: string | Buffer; contentType: string }> {
  if (path === "model.js") return { body: model, contentType: "text/javascript" };
  const file = path.startsWith("highlight/") ? join(HIGHLIGHT, path.slice("highlight/".length)) : join(PAGE, path);
  return { body: await readFile(file), contentType: TYPES[extname(file)] ?? "application/octet-stream" };
}

beforeAll(async () => {
  const bundled = await build({
    entryPoints: [join(import.meta.dirname, "..", "src", "page", "index.ts")],
    bundle: true, write: false, format: "iife", globalName: "ReviewModel", target: "es2022",
  });
  model = bundled.outputFiles[0]!.text;
  const executablePath = process.env.CHROME;
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});

afterAll(async () => {
  await browser?.close();
});

async function open(
  viewport: { width: number; height: number },
  fixture: Fixture = FIXTURE,
  drawn = true,
): Promise<Page> {
  const page = await browser.newPage({ viewport });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  (page as unknown as { errors: string[] }).errors = errors;
  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    await route.fulfill(await served(path));
  });
  await page.addInitScript(fakeDevhub, fixture);
  await page.goto(`${ORIGIN}/index.html`);
  if (!drawn) return page;
  try {
    await page.locator("#content .row").first().waitFor({ timeout: 10_000 });
  } catch (error) {
    const shown = await page.locator("#error-text").textContent();
    throw new Error(`the page did not draw a.ts: ${String(error)}; page errors: ${JSON.stringify(errors)}; its banner: ${shown}`);
  }
  return page;
}

const requests = (page: Page) =>
  page.evaluate(() => (window as unknown as { __requests: { op: string; args: Record<string, unknown> }[] }).__requests);

const noErrors = async (page: Page) => {
  expect(await page.locator("#error").isHidden()).toBe(true);
  expect((page as unknown as { errors: string[] }).errors).toEqual([]);
};

describe("a failure", () => {
  const banner = (page: Page) => page.locator("#error-text").textContent();
  const unhandled = (page: Page) => page.evaluate(() => (window as unknown as { __unhandled: string[] }).__unhandled);

  it("refused by the part is its sentence in the banner, handled by the page", async () => {
    const page = await open(WIDE);
    await page.evaluate(() =>
      (window as unknown as { __refuse: (s: string) => void }).__refuse("このワークスペースに Agent がいません。Agent を起動してください。"),
    );
    await page.locator("#submit-review").click();
    await page.locator("#error").waitFor();
    expect(await banner(page)).toBe("このワークスペースに Agent がいません。Agent を起動してください。");
    await page.waitForTimeout(100);
    expect(await unhandled(page)).toEqual([]);
    await page.close();
  });

  it("of the page itself is shown with its stack, so it says where it broke, and is handled", async () => {
    const page = await open(WIDE);
    await page.evaluate(() => (window as unknown as { __tell: (m: unknown) => void }).__tell({ type: "bogus" }));
    await page.locator("#error").waitFor();
    expect(await banner(page)).toMatch(
      /^Error: the review's part told what this page does not know: bogus\n\s+at told \(http:\/\/frame\.test\/app\.js:\d+:\d+\)/u,
    );
    await page.waitForTimeout(100);
    expect(await unhandled(page)).toEqual([]);
    await page.close();
  });
});

describe("the base of the diff", () => {
  it("is taken as it is written, with Enter, in a frame that may submit no form; one that is not there is said there", async () => {
    const outer = await browser.newPage({ viewport: WIDE });
    await outer.route(`${ORIGIN}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname.slice(1);
      if (path === "devhub.html") {
        // As DevHub draws a page's frame (its `Frame.tsx`).
        await route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><iframe sandbox="allow-scripts allow-same-origin" src="${ORIGIN}/index.html" style="width:1300px;height:700px"></iframe>`,
        });
        return;
      }
      await route.fulfill(await served(path));
    });
    await outer.addInitScript(fakeDevhub, FIXTURE);
    await outer.goto(`${ORIGIN}/devhub.html`);
    const page = outer.frameLocator("iframe");
    await page.locator("#content .row").first().waitFor({ timeout: 10_000 });

    await page.locator("#scope").selectOption("revision");
    const input = page.locator("#revision-input");
    await input.fill("nowhere");
    await input.press("Enter");
    await page.locator("#revision-error").waitFor();
    expect(await page.locator("#revision-error").textContent()).toBe("「nowhere」とは比べられません");
    expect(await page.locator("#error").isHidden()).toBe(true);
    expect(await input.inputValue()).toBe("nowhere");

    await input.fill("feature-parent");
    expect(await page.locator("#revision-error").isHidden()).toBe(true);
    await input.press("Enter");
    await expect.poll(() => input.evaluate((one) => one === document.activeElement)).toBe(false);
    expect(await input.inputValue()).toBe("feature-parent");
    expect(await page.locator("#scope").inputValue()).toBe("revision");
    const asked = await page.locator("body").evaluate(() =>
      (window as unknown as { __requests: { op: string; args: unknown }[] }).__requests.filter((one) => one.op === "revision"),
    );
    expect(asked.map((one) => one.args)).toEqual([{ revision: "nowhere" }, { revision: "feature-parent" }]);
    await outer.close();
  });

  it("is said with how it was chosen, and what may be wrong with it", async () => {
    const page = await open(WIDE);
    const how = page.locator("#base-how");
    expect(await page.locator("#base").textContent()).toBe("基準 main (0123456)");
    expect(await how.textContent()).toBe("分かれた元のブランチ");
    const say = (base: Record<string, unknown>) =>
      page.evaluate(
        ([files, one]) =>
          (window as unknown as { __tell: (m: unknown) => void }).__tell({
            type: "files",
            scope: { kind: "branch" },
            files: { ...(files as object), diff: { args: [], base: { name: "x", commit: "0123456789", ...(one as object) } } },
            error: null,
          }),
        [FIXTURE.files, base] as const,
      );
    for (const [base, text] of [
      [{ by: "pullRequest", pullRequest: 12 }, "PR #12 のベース"],
      [{ by: "nearest", tied: 3 }, "分かれた元のブランチ (ほか 3 本も同じ近さ)"],
      [{ by: "choice" }, "このブランチの基準に選んだもの"],
      [{ by: "default" }, "既定のブランチ"],
    ] as const) {
      await say(base);
      await expect.poll(() => how.textContent()).toBe(text);
    }
    await say({
      by: "nearest", rewritten: true, asking: true, doubt: { code: "noGh", text: "gh is not installed" },
      others: [{ name: "develop", by: "default", commits: 4 }],
    });
    const notes = page.locator("#base-notes p");
    await expect.poll(() => notes.allTextContents()).toEqual([
      "x は分かれたあとに書き換えられています。分かれたときのコミットと比べています。",
      "gh が見つからないので、PR のベースを確かめられません。",
      "GitHub に PR のベースを確かめています…",
    ]);
    const other = page.locator("#base-others button");
    expect(await other.textContent()).toBe("develop既定のブランチ · 4 コミット");
    await other.click();
    expect((await requests(page)).filter((one) => one.op === "chooseBase")).toEqual([{ op: "chooseBase", args: { base: "develop" } }]);
    await say({ by: "name" });
    await expect.poll(() => how.isHidden()).toBe(true);
    await noErrors(page);
    await page.close();
  });
});

describe("a press", () => {
  const SLOW: Fixture = { ...FIXTURE, answerAfter: 400 };
  const refuse = (page: Page, sentence: string) =>
    page.evaluate((one) => (window as unknown as { __refuse: (s: string) => void }).__refuse(one), sentence);
  const ops = async (page: Page, op: string) => (await requests(page)).filter((one) => one.op === op);
  /** What `read` sees once the press's own task is done, long before the part answers. */
  const pressed = (page: Page, selector: string, read: string) =>
    page.evaluate(([one, code]) => {
      document.querySelector<HTMLElement>(one!)!.click();
      return new Function(`return ${code!}`)() as unknown;
    }, [selector, read]);

  it("shows at once what it does, before the part answers", async () => {
    const page = await open(WIDE, SLOW);
    expect(await pressed(page, '#tree [data-path="src/b.ts"] input', "document.querySelector('#progress-text').textContent")).toBe("1 / 2 確認済み");
    expect(await pressed(page, '#list-toggle [data-list="paths"]', "document.querySelectorAll('#tree .dir').length")).toBe(0);
    expect(await pressed(page, "#only-unviewed", "document.querySelectorAll('#tree .file').length")).toBe(1);
    expect(await pressed(page, '#layout-toggle [data-layout="inline"]', "document.querySelectorAll('#content .inline').length")).toBe(1);
    await page.waitForTimeout(600);
    expect(await page.locator("#progress-text").textContent()).toBe("1 / 2 確認済み");
    await noErrors(page);
    await page.close();
  });

  it("refused is taken back, and said", async () => {
    const page = await open(WIDE, SLOW);
    await refuse(page, "見ているあいだに変わりました。");
    expect(await pressed(page, '#tree [data-path="src/b.ts"] input', "document.querySelector('#progress-text').textContent")).toBe("1 / 2 確認済み");
    await page.locator("#error").waitFor();
    expect(await page.locator("#error-text").textContent()).toBe("見ているあいだに変わりました。");
    expect(await page.locator("#progress-text").textContent()).toBe("0 / 2 確認済み");
    expect(await page.locator('#tree [data-path="src/b.ts"] input').isChecked()).toBe(false);
    await page.close();
  });

  it("changes only what differs: the other rows, their focus and the code's scroll stay", async () => {
    const page = await open({ width: 1400, height: 300 });
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      w.row = document.querySelector('#tree [data-path="src/a.ts"]');
      w.line = document.querySelector('#content .row[data-line="20"]');
      document.querySelector("#content")!.scrollTop = 120;
      (w.row as HTMLElement).focus();
    });
    await page.keyboard.press(" ");
    await page.locator('#tree [data-path="src/a.ts"].reviewed').waitFor();
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      return [
        w.row === document.querySelector('#tree [data-path="src/a.ts"]'), w.row === document.activeElement,
        w.line === document.querySelector('#content .row[data-line="20"]'), document.querySelector("#content")!.scrollTop,
      ];
    })).toEqual([true, true, true, 120]);
    await noErrors(page);
    await page.close();
  });

  it("twice adds a comment and sends the review once", async () => {
    const page = await open(WIDE, SLOW);
    await page.locator('#content .num.new[data-line="4"]').click();
    await page.keyboard.type("一度だけ");
    await page.evaluate(() => {
      const add = document.querySelector<HTMLElement>("#content .composer .primary")!;
      add.click();
      add.click();
      const send = document.querySelector<HTMLElement>("#submit-review")!;
      send.click();
      send.click();
    });
    expect(await page.locator("#submit-review").textContent()).toBe("送っています…");
    expect(await page.locator("#content .thread.sending", { hasText: "一度だけ" }).count()).toBe(1);
    await page.waitForTimeout(600);
    expect((await ops(page, "comment")).map((one) => one.args)).toEqual([
      { path: "src/a.ts", side: "new", start: 5, end: 5, quote: " line 5", body: "一度だけ", kind: "comment" },
    ]);
    expect(await ops(page, "submit")).toHaveLength(1);
    await noErrors(page);
    await page.close();
  });
});

describe("words being written", () => {
  const text = (page: Page) => page.locator("#content .composer textarea");
  const line = (page: Page, n: number) => page.locator(`#content .num.new[data-line="${n - 1}"]`);

  it("stay at their lines when another line, Esc or another file is pressed, and are gone on with there", async () => {
    const page = await open(WIDE);
    await line(page, 5).click();
    await page.keyboard.type("五行目");
    await line(page, 6).click();
    expect(await text(page).inputValue()).toBe("");
    expect(await page.locator("#content .thread.draft .preview").allTextContents()).toEqual(["五行目"]);
    await page.keyboard.type("六行目");
    await page.keyboard.press("Escape");
    expect(await page.locator("#content .thread.draft .preview").allTextContents()).toEqual(["五行目", "六行目"]);
    await page.locator('#tree [data-path="src/b.ts"]').click();
    await page.locator("#crumb-name", { hasText: "b.ts" }).waitFor();
    await page.locator("#threads .thread-item.draft", { hasText: "五行目" }).click();
    await text(page).waitFor();
    expect(await text(page).inputValue()).toBe("五行目");
    expect(await page.locator("#crumb-name").textContent()).toBe("a.ts");
    await page.locator("#content .composer button", { hasText: "やめる" }).click();
    expect(await page.locator("#content .thread.draft .preview").allTextContents()).toEqual(["六行目"]);
    await expect.poll(async () => (await requests(page)).filter((one) => one.op === "draft").at(-1)?.args.draft).toMatchObject({ text: "" });
    await noErrors(page);
    await page.close();
  });

  it("are back at their lines when the part refuses them", async () => {
    const page = await open(WIDE);
    await line(page, 5).click();
    await page.keyboard.type("送れない");
    await page.evaluate(() => (window as unknown as { __refuse: (s: string) => void }).__refuse("送れません。"));
    // The draft being kept is not what is refused.
    await page.evaluate(() => document.querySelector<HTMLElement>("#content .composer .primary")!.click());
    await page.locator("#error").waitFor();
    expect(await page.locator("#content .thread.draft .preview").allTextContents()).toEqual(["送れない"]);
    expect(await page.locator("#content .thread", { hasText: "送れない" }).count()).toBe(1);
    await page.close();
  });

  it("are there in a page drawn anew", async () => {
    const place = { kind: "lines", path: "src/a.ts", side: "new", start: 5, end: 6, ask: "comment" };
    const page = await open(WIDE, { ...FIXTURE, drafts: [{ place, text: "前の画面で" }] });
    await page.locator("#content .thread.draft .thread-head").click();
    expect(await text(page).inputValue()).toBe("前の画面で");
    await noErrors(page);
    await page.close();
  });

  it("over a comment stay as its draft", async () => {
    const page = await open(WIDE);
    const comment = page.locator('#content .thread[data-root="1"] .comment');
    await comment.hover();
    await comment.locator('[data-action="edit"]').click();
    await text(page).fill("名前を短くする");
    await page.keyboard.press("Escape");
    expect(await comment.locator(".body").textContent()).toBe("名前を変える");
    await comment.locator(".edit-draft").click();
    expect(await text(page).inputValue()).toBe("名前を短くする");
    await noErrors(page);
    await page.close();
  });
});

describe("a wide page", () => {
  it("has the review's column, its filters and its foot; the header has no review actions", async () => {
    const page = await open(WIDE);
    expect(await page.locator("#panel").isVisible()).toBe(true);
    expect(await page.locator("#thread-filter").isVisible()).toBe(true);
    expect((await page.locator("#thread-filter button").allTextContents()).map((t) => t.replace(/\s+/gu, " ").trim())).toEqual(["保留中 2", "送信済み 1", "すべて 3"]);
    expect(await page.locator("#submit-review").isVisible()).toBe(true);
    expect(await page.locator("#panel #overall").isVisible()).toBe(true);
    expect(await page.locator("#review-actions").isHidden()).toBe(true);
    await noErrors(page);
    await page.close();
  });
});

describe("a narrow page (DevHub's side page)", () => {
  it("drops the column and its filters; レビューを送信 and the comments' button are in the header", async () => {
    const page = await open(NARROW);
    expect(await page.locator("#panel").isHidden()).toBe(true);
    expect(await page.locator("#thread-filter").isHidden()).toBe(true);
    expect(await page.getByRole("button", { name: /^(保留中|送信済み|すべて)/u }).count()).toBe(0);
    expect(await page.locator("#panel-button").isHidden()).toBe(true);
    const header = page.locator("#file-header");
    expect(await header.locator("#header-submit").innerText()).toBe("レビューを送信 (2)");
    expect(await header.locator("#comments-button").isVisible()).toBe(true);
    expect(await page.locator("#comments-count").innerText()).toBe("3");
    // The header's buttons are inside the page: nothing runs past its edge.
    const right = await header.locator("#header-submit").evaluate((node) => node.getBoundingClientRect().right);
    expect(right).toBeLessThanOrEqual(NARROW.width);
    await noErrors(page);
    await page.close();
  });

  it("sends the review from the header", async () => {
    const page = await open(NARROW);
    await page.locator("#header-submit").click();
    await page.locator("#toast", { hasText: "Claude 1 にレビューを送りました。" }).waitFor();
    expect((await requests(page)).map((r) => r.op)).toContain("submit");
    await noErrors(page);
    await page.close();
  });

  it("moves the column's controls into the popover, and back when the page widens", async () => {
    const page = await open(NARROW);
    expect(await page.locator("#pop-foot #overall").count()).toBe(1);
    expect(await page.locator("#pop-foot #mode").count()).toBe(1);
    expect(await page.locator("#pop-agent #agent").count()).toBe(1);
    await page.setViewportSize(WIDE);
    await page.locator("#panel #overall").waitFor();
    expect(await page.locator("#panel #panel-foot").count()).toBe(1);
    expect(await page.locator("#panel #agent").count()).toBe(1);
    expect(await page.locator("#review-actions").isHidden()).toBe(true);
    await page.setViewportSize(NARROW);
    await page.locator("#pop-foot #overall").waitFor({ state: "attached" });
    await noErrors(page);
    await page.close();
  });
});

describe("the comments' popover", () => {
  it("opens under its button, its arrow pointing up at it, and lists every comment", async () => {
    const page = await open(NARROW);
    await page.locator("#comments-button").click();
    const pop = page.locator("#comments-pop");
    expect(await pop.isVisible()).toBe(true);
    expect(await page.locator("#comments-button").getAttribute("aria-expanded")).toBe("true");
    const geometry = await page.evaluate(() => {
      const button = document.querySelector("#comments-button")!.getBoundingClientRect();
      const node = document.querySelector("#comments-pop")!;
      const box = node.getBoundingClientRect();
      const arrow = getComputedStyle(node, "::before");
      return {
        buttonBottom: button.bottom,
        buttonMiddle: button.left + button.width / 2,
        top: box.top,
        left: box.left,
        right: box.right,
        arrowLeft: parseFloat(arrow.left),
        arrowTop: parseFloat(arrow.top),
        arrowTransform: arrow.transform,
      };
    });
    expect(geometry.top).toBeGreaterThan(geometry.buttonBottom);
    expect(geometry.right).toBeLessThanOrEqual(NARROW.width);
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    // The arrow stands above the popover's top edge, centred under the button.
    expect(geometry.arrowTop).toBeLessThan(0);
    expect(Math.abs(geometry.left + 1 + geometry.arrowLeft - geometry.buttonMiddle)).toBeLessThan(1.5);
    expect(geometry.arrowTransform).not.toBe("none");
    // No filters: pending and sent alike.
    expect(await pop.locator(".pop-item").count()).toBe(3);
    expect(await pop.locator(".pop-item.sent").count()).toBe(1);
    expect(await pop.locator(".group-head").allInnerTexts()).toEqual(["src/a.ts", "src/b.ts"]);
    await noErrors(page);
    await page.close();
  });

  it("goes to a comment when one is clicked, and closes", async () => {
    const page = await open(NARROW);
    await page.locator("#comments-button").click();
    await page.locator('#comments-pop .pop-item[data-comment="2"]').click();
    expect(await page.locator("#comments-pop").isHidden()).toBe(true);
    await page.locator("#crumb-name", { hasText: "b.ts" }).waitFor();
    // The sent comment is shown opened at its line.
    const thread = page.locator('#content .thread[data-root="2"]');
    await thread.waitFor();
    expect(await thread.locator(".body").innerText()).toBe("これは要る?");
    expect(await page.locator('#content .row[data-line="4"]').getAttribute("data-mark")).toBe("sent");
    await noErrors(page);
    await page.close();
  });

  it("closes with Esc and with a click outside it", async () => {
    const page = await open(NARROW);
    await page.locator("#comments-button").click();
    await page.keyboard.press("Escape");
    expect(await page.locator("#comments-pop").isHidden()).toBe(true);
    await page.keyboard.press("Shift+C");
    expect(await page.locator("#comments-pop").isVisible()).toBe(true);
    await page.locator("#content").click({ position: { x: 200, y: 300 } });
    expect(await page.locator("#comments-pop").isHidden()).toBe(true);
    await noErrors(page);
    await page.close();
  });

  it("takes a reply: a new comment on the same lines", async () => {
    const page = await open(NARROW);
    await page.locator("#comments-button").click();
    const item = page.locator('#comments-pop .pop-item[data-comment="3"]');
    await item.hover();
    await item.locator('[data-action="reply"]').click();
    const composer = page.locator("#comments-pop .pop-composer");
    expect(await composer.locator(".title").innerText()).toBe("L20–21 への返信");
    await composer.locator("textarea").fill("こちらも");
    await composer.locator("button.primary").click();
    await page.locator("#comments-pop .pop-item", { hasText: "こちらも" }).waitFor();
    const comment = (await requests(page)).find((r) => r.op === "comment");
    expect(comment?.args).toMatchObject({ path: "src/a.ts", start: 20, end: 21, body: "こちらも", kind: "comment" });
    // Still open, the composer gone.
    expect(await page.locator("#comments-pop").isVisible()).toBe(true);
    expect(await composer.count()).toBe(0);
    expect(await page.locator("#comments-count").innerText()).toBe("4");
    await noErrors(page);
    await page.close();
  });
});

describe("a reply in the code", () => {
  it("opens the composer under the comment's lines and sends a comment on them", async () => {
    const page = await open(NARROW);
    const comment = page.locator('#content .thread[data-root="1"] .comment');
    await comment.hover();
    await comment.locator('[data-action="reply"]').click();
    const composer = page.locator("#content .composer.new");
    expect(await composer.locator(".title").innerText()).toBe("L3 への返信");
    await composer.locator("textarea").fill("やはり");
    await composer.locator("textarea").press("Control+Enter");
    await page.locator('#content .thread .body', { hasText: "やはり" }).waitFor();
    const sent = (await requests(page)).find((r) => r.op === "comment");
    expect(sent?.args).toMatchObject({ path: "src/a.ts", start: 3, end: 3, body: "やはり" });
    await noErrors(page);
    await page.close();
  });
});

describe("a review not read yet", () => {
  it("is said in the banner, not drawn as an empty review; what the person does waits, and asks for it again", async () => {
    const page = await open(WIDE, { ...FIXTURE, helloRefusals: 1 }, false);
    await page.locator("#error").waitFor();
    expect(await page.locator("#error-text").textContent()).toBe(
      "レビューを読み込めませんでした: storage.json cannot be read\nページをクリックすると読み直します。",
    );
    // The toggle of the issue: no TypeError, no request on a review not read.
    await page.locator("#only-unviewed").click();
    await page.locator("#content .row").first().waitFor({ timeout: 10_000 });
    const ops = (await requests(page)).map((one) => one.op);
    expect(ops.filter((op) => op === "hello")).toHaveLength(2);
    expect(ops).not.toContain("set");
    await noErrors(page);
    await page.close();
  });
});

describe("the Agent the review goes to", () => {
  it("is chosen among the Workspace's Agents when it has two or more, the choice sent to the part", async () => {
    const page = await open(WIDE, {
      ...FIXTURE,
      agents: [
        { id: "agent-1", name: "Claude 1" },
        { id: "agent-2", name: "Codex 2" },
      ],
    });
    const choice = page.locator("#panel #agent select.agent-choice");
    expect(await choice.locator("option").allInnerTexts()).toEqual(["Claude 1", "Codex 2"]);
    expect(await choice.inputValue()).toBe("agent-1");
    await choice.selectOption("agent-2");
    await expect
      .poll(async () => (await requests(page)).filter((one) => one.op === "chooseAgent"))
      .toEqual([{ op: "chooseAgent", args: { id: "agent-2" } }]);
    await expect.poll(() => page.locator("#panel #agent .pill").getAttribute("data-agent")).toBe("agent-2");
    await noErrors(page);
    await page.close();
  });

  it("says what to do when the Workspace has no Agent", async () => {
    const page = await open(WIDE, { ...FIXTURE, agent: null as unknown as Fixture["agent"], agents: [] });
    expect(await page.locator("#panel #agent").innerText()).toBe("このワークスペースに Agent がいません。Agent を起動してください。");
    await noErrors(page);
    await page.close();
  });

  it("is a pill: a glyph and the name on a hairline, round-ended chip", async () => {
    const page = await open(WIDE);
    const agent = page.locator("#panel #agent");
    expect(await agent.locator(".label").innerText()).toBe("送り先");
    const pill = agent.locator(".pill");
    expect(await pill.innerText()).toBe("Claude 1");
    expect(await pill.locator("svg.icon").count()).toBe(1);
    const style = await pill.evaluate((node) => {
      const s = getComputedStyle(node);
      return { radius: s.borderTopLeftRadius, shadow: s.boxShadow, height: node.getBoundingClientRect().height, background: s.backgroundColor };
    });
    expect(style.radius).toBe("999px");
    expect(style.shadow).toContain("inset");
    expect(style.height).toBe(18);
    expect(style.background).not.toBe("rgba(0, 0, 0, 0)");
    await noErrors(page);
    await page.close();
  });

  it("is a link, as DevHub's chips are: a click, Enter or Space has DevHub follow the Agent's devhub: link", async () => {
    const page = await open(WIDE);
    const pill = page.locator("#panel #agent .pill");
    expect(await pill.evaluate((node) => node.tagName)).toBe("BUTTON");
    expect(await pill.getAttribute("role")).toBe("link");
    expect(await pill.getAttribute("data-link")).toBe("devhub:agent/agent-1");
    const resting = await pill.evaluate((node) => getComputedStyle(node).backgroundColor);
    await pill.hover();
    const hovered = await pill.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(hovered).not.toBe(resting);
    expect(await pill.evaluate((node) => getComputedStyle(node).cursor)).toBe("pointer");
    const opened = async () => (await requests(page)).filter((one) => one.op === "openAgent");
    await pill.click();
    await expect.poll(opened).toEqual([{ op: "openAgent", args: { id: "agent-1" } }]);
    // The keyboard's focus: the accent's ring, as DevHub's chip has.
    await page.keyboard.press("Shift");
    await pill.focus();
    expect(await pill.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    expect(await pill.evaluate((node) => getComputedStyle(node).outlineStyle)).toBe("solid");
    await page.keyboard.press("Enter");
    await page.keyboard.press(" ");
    await expect.poll(async () => (await opened()).length).toBe(3);
    // The page's own keys are not reached: Space did not move or mark anything.
    expect((await requests(page)).filter((one) => one.op === "mark")).toEqual([]);
    await noErrors(page);
    await page.close();
  });

  it("is a pill and no link on a DevHub without links.open: nothing to click, focus or follow", async () => {
    const page = await open(WIDE);
    await page.evaluate(() =>
      (window as unknown as { __setAgent: (a: unknown) => void }).__setAgent({ id: "agent-1", name: "Claude 1", link: null }),
    );
    const pill = page.locator("#panel #agent .pill");
    await expect.poll(() => pill.evaluate((node) => node.tagName)).toBe("SPAN");
    expect(await pill.innerText()).toBe("Claude 1");
    expect(await pill.getAttribute("role")).toBeNull();
    expect(await pill.evaluate((node) => getComputedStyle(node).cursor)).not.toBe("pointer");
    expect(await pill.evaluate((node) => node.tabIndex)).toBe(-1);
    await pill.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await requests(page)).filter((one) => one.op === "openAgent")).toEqual([]);
    expect(await page.locator("#toast").isVisible()).toBe(false);
    await noErrors(page);
    await page.close();
  });

  it("is a sentence when there is no Agent, and in the popover of a narrow page", async () => {
    const page = await open(NARROW);
    await page.locator("#comments-button").click();
    expect(await page.locator("#comments-pop .pop-head .pill").innerText()).toBe("Claude 1");
    await page.evaluate(() => (window as unknown as { __setAgent: (a: null) => void }).__setAgent(null));
    await page.locator("#comments-pop .pill.missing", { hasText: "Agent がいません" }).waitFor();
    expect(await page.locator("#comments-pop .pop-head .label").count()).toBe(0);
    await noErrors(page);
    await page.close();
  });
});

describe("a comment on an element of DevHub's browser", () => {
  const ELEMENT = {
    url: "https://app.example.test/settings",
    title: "Settings",
    selector: '[data-testid="save"]',
    xpath: "/html/body/button",
    tag: "button",
    text: "Save",
    box: { x: 100, y: 120, width: 140, height: 40 },
  };
  const pick = (page: Page, element: unknown) =>
    page.evaluate((one) => (window as unknown as { __pick: (e: unknown) => void }).__pick(one), element);

  it("is written for the element DevHub's browser picked, added to the review, and listed as an element", async () => {
    const page = await open(WIDE);
    await pick(page, ELEMENT);
    await page.locator("#pick-element").click();
    const composer = page.locator("#threads .element-composer");
    await composer.waitFor();
    expect(await composer.locator(".title").textContent()).toBe("要素へのコメント: <button> Save");
    expect(await composer.locator(".element-where").textContent()).toBe(ELEMENT.url);
    expect(await page.evaluate(() => document.activeElement?.closest(".element-composer") !== null)).toBe(true);
    await page.keyboard.type("余白を詰めて");
    await composer.locator("button.primary").click();
    await page.locator("#threads .element-item").waitFor();
    expect(await page.locator("#threads .element-composer").count()).toBe(0);
    expect(await page.locator("#threads .group-head").first().textContent()).toBe("ブラウザの要素");
    expect(await page.locator("#threads .element-item .preview").textContent()).toBe("余白を詰めて");
    expect(await page.locator("#submit-review").textContent()).toBe("レビューを送信 (3)");
    const asked = (await requests(page)).filter((one) => one.op === "pickElement" || one.op === "elementComment");
    expect(asked).toEqual([
      { op: "pickElement", args: {} },
      { op: "elementComment", args: { element: ELEMENT, body: "余白を詰めて" } },
    ]);
    await noErrors(page);
    await page.close();
  });

  it("is opened from the part's snapshot when the page is drawn anew after the pick, and lets the part drop the element when stopped", async () => {
    // DevHub's side page is drawn anew when its tab is shown again after
    // DevHub showed its browser: the element picked comes with hello.
    const page = await open(NARROW, { ...FIXTURE, picked: ELEMENT });
    const composer = page.locator("#pop-list .element-composer");
    await composer.waitFor();
    expect(await composer.locator(".title").textContent()).toBe("要素へのコメント: <button> Save");
    await composer.locator("button", { hasText: "やめる" }).click();
    await page.waitForFunction(() => document.querySelector(".element-composer") === null);
    expect((await requests(page)).filter((one) => one.op === "dropPicked")).toEqual([{ op: "dropPicked", args: {} }]);
    // A snapshot that says it again (another pick) opens it again.
    await page.evaluate((one) => (window as unknown as { __keep: (e: unknown) => void }).__keep(one), ELEMENT);
    await composer.waitFor();
    await noErrors(page);
    await page.close();
  });

  it("says so when no element was picked, and writes nothing", async () => {
    const page = await open(WIDE);
    await page.locator("#pick-element").click();
    await page.locator("#toast").waitFor();
    expect(await page.locator("#toast").textContent()).toBe("要素は選ばれませんでした。");
    expect(await page.locator(".element-composer").count()).toBe(0);
    await noErrors(page);
    await page.close();
  });

  it("is written in the popover on a narrow page", async () => {
    const page = await open(NARROW);
    await pick(page, ELEMENT);
    await page.locator("#comments-button").click();
    await page.locator("#comments-pop #pick-element").click();
    await page.locator("#pop-list .element-composer").waitFor();
    await page.keyboard.type("ここ");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await page.locator("#pop-list .element-item").waitFor();
    expect(await page.locator("#pop-list .element-composer").count()).toBe(0);
    await noErrors(page);
    await page.close();
  });
});
