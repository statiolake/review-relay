/**
 * How everything on the page is drawn: an element is described whole, and
 * what is there already is made what is described. An element so keeps its
 * focus, its scroll and its transitions, and outlives what it was drawn
 * from: it has no listener of its own, and says by `data-do` which command
 * a press of it runs (`commands.ts`).
 */

type Child = Node | string | false | null | undefined;
type Attributes = Readonly<Record<string, string | number | boolean | null | undefined>>;

export function el(tag: string, attributes: Attributes = {}, ...children: readonly (Child | readonly Child[])[]): HTMLElement {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat() as Child[]) {
    if (child !== false && child !== null && child !== undefined) node.append(child);
  }
  return node;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`the page has no #${id}`);
  return node as T;
}

/** One of DevHub's elements (`<dh-status>`): it draws what is in it, and only its attributes are said. */
const isPart = (node: Element): boolean => node.localName.startsWith("dh-");

function sameKind(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
  if (!(a instanceof Element) || !(b instanceof Element)) return true;
  return a.classList[0] === b.classList[0] && a.getAttribute("data-do") === b.getAttribute("data-do") && a.id === b.id;
}

/** Makes `node` what `next` is, or puts `next` in its place when it is another thing. Answers the one that is there. */
export function morph(node: Node, next: Node): Node {
  if (node === next) return node;
  if (!sameKind(node, next)) {
    (node as ChildNode).replaceWith(next);
    return next;
  }
  if (!(node instanceof Element) || !(next instanceof Element)) {
    if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue;
    return node;
  }
  const part = isPart(node);
  if (part && next.childElementCount > 0) {
    // What it holds of ours is among what it drew: put anew when it is said anew.
    node.replaceWith(next);
    return next;
  }
  for (const { name } of [...node.attributes]) {
    if (!next.hasAttribute(name) && !(part && !["word", "why", "worded", "message"].includes(name))) node.removeAttribute(name);
  }
  for (const { name, value } of next.attributes) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  if (node instanceof HTMLInputElement) node.checked = next.hasAttribute("checked");
  if (part || node instanceof HTMLTextAreaElement) return node;
  const children = [...next.childNodes];
  while (node.childNodes.length > children.length) node.lastChild!.remove();
  children.forEach((child, index) => {
    const there = node.childNodes[index];
    if (there === undefined) node.append(child);
    else morph(there, child);
  });
  return node;
}

/** What an element was drawn from, by which it is known to be as it should. */
const drawnFrom = new WeakMap<Node, string>();

/** Whether `node` is as `sig` describes it; it is said to be from now on. */
export function drawnAs(node: Node, sig: string): boolean {
  if (drawnFrom.get(node) === sig) return true;
  drawnFrom.set(node, sig);
  return false;
}

/** Draws `children` in `container`, unless they are described as they were: `sig` is everything they are drawn from. */
export function draw(container: HTMLElement, sig: string, children: () => readonly Child[]): void {
  if (drawnAs(container, sig)) return;
  const next = container.cloneNode(false) as HTMLElement;
  for (const child of children()) if (child !== false && child !== null && child !== undefined) next.append(child);
  const wanted = [...next.childNodes];
  while (container.childNodes.length > wanted.length) container.lastChild!.remove();
  wanted.forEach((child, index) => {
    const there = container.childNodes[index];
    if (there === undefined) container.append(child);
    else morph(there, child);
  });
}

// --- the parts written most ---------------------------------------------------

export const icon = (name: string, className = ""): HTMLElement =>
  el("span", { class: `dh-icon dh-icon-${name}${className && ` ${className}`}`, "aria-hidden": "true" });

/** A path whose folders give way before its name does. */
export function pathOf(path: string): HTMLElement {
  const slash = path.lastIndexOf("/") + 1;
  return el("span", { class: "dh-path", title: path },
    slash > 0 && el("span", { class: "dh-path-head" }, path.slice(0, slash)),
    el("span", { class: "dh-path-tail" }, path.slice(slash)));
}

/** A button's words that keep their width while it works. */
export const busyWords = (words: string): HTMLElement =>
  el("span", { class: "dh-button-glyph" }, el("span", {}, words), el("span", { class: "dh-spinner" }));

/** Opens what a button of the page (of the dialog, while one is over it) opens, from that button, or puts it away. */
export function openMenu(id: string): void {
  const over = document.querySelector("dialog[open]") ?? document;
  const source = [...over.querySelectorAll<HTMLElement>(`[popovertarget="${id}"]`)].find((one) => one.checkVisibility());
  byId(id).togglePopover({ ...(source && { source }) } as never);
}
