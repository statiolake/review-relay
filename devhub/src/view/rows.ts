/**
 * A long list of rows, of which only those in sight are in the document: the
 * code of a file, and the list of files. Each row has its key, and its
 * height, given or measured. A row that is drawn stays the same element for
 * as long as it is in sight, and one that holds the keys (a composer) stays
 * wherever the list is scrolled to.
 */
import { arrive, leave } from "/.devhub/parts.js";
import { drawnAs, morph } from "./dom.js";

export interface Row {
  readonly key: string;
  /** The height every such row has; a row without one is measured. */
  readonly height?: number;
}

/** Where the list is scrolled to: the row at the top of what is seen, and how far above it the top is. */
export interface Top {
  readonly key: string | null;
  readonly offset: number;
}

export interface RowsOptions<R extends Row> {
  /** What scrolls, the rows' box, which stays in sight in it, and the box their whole height is given to. */
  readonly scroller: HTMLElement;
  readonly body: HTMLElement;
  readonly track: HTMLElement;
  /** Everything the row is drawn from. */
  sig(row: R): string;
  make(row: R): HTMLElement;
  /** The rows in sight are others, or of other heights. */
  moved?(): void;
}

/** How far beyond what is seen rows are drawn, so that a small scroll makes none. */
const BEYOND = 480;
/** A row not measured yet. */
const GUESS = 120;

export class Rows<R extends Row> {
  readonly #to: RowsOptions<R>;
  #rows: readonly R[] = [];
  #index = new Map<string, number>();
  /** Each row's top, and after the last one the height of all. */
  #tops = new Float64Array(1);
  readonly #heights = new Map<string, number>();
  readonly #nodes = new Map<string, HTMLElement>();
  readonly #keys = new WeakMap<Element, string>();
  readonly #measuring: ResizeObserver;

  constructor(options: RowsOptions<R>) {
    this.#to = options;
    options.scroller.addEventListener("scroll", () => this.draw(), { passive: true });
    this.#measuring = new ResizeObserver(() => this.#measured());
    new ResizeObserver(() => this.draw()).observe(options.scroller);
  }

  get rows(): readonly R[] {
    return this.#rows;
  }

  indexOf(key: string): number {
    return this.#index.get(key) ?? -1;
  }

  nodeOf(key: string): HTMLElement | undefined {
    return this.#nodes.get(key);
  }

  topOf(index: number): number {
    return this.#tops[Math.max(0, Math.min(index, this.#rows.length))]!;
  }

  heightOf(index: number): number {
    return this.topOf(index + 1) - this.topOf(index);
  }

  /** The row at `y`, from the top of the list. */
  at(y: number): number {
    let low = 0;
    let high = this.#rows.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.#tops[middle]! <= y) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /** The key of the row an element of it is in. */
  keyOf(node: Element): string | null {
    for (let one: Element | null = node; one !== null && one !== this.#to.body; one = one.parentElement) {
      if (one.parentElement === this.#to.body) return this.#keys.get(one) ?? null;
    }
    return null;
  }

  get top(): Top {
    const { scrollTop } = this.#to.scroller;
    const at = this.at(scrollTop);
    return { key: this.#rows[at]?.key ?? null, offset: this.topOf(at) - scrollTop };
  }

  /** Scrolls so that `top` is where it was; a row that is gone leaves the scroll as it is. */
  restore(top: Top): void {
    const at = top.key === null ? -1 : this.indexOf(top.key);
    if (at >= 0) this.#to.scroller.scrollTop = this.topOf(at) - top.offset;
    this.draw();
  }

  /** Scrolls as little as shows the row with `margin` around it; `at`, the share of the height it is put at when it is out of sight. */
  reveal(index: number, margin: number, at?: number): void {
    const { scroller } = this.#to;
    const top = this.topOf(index);
    const bottom = top + this.heightOf(index);
    const seen = scroller.scrollTop;
    const height = scroller.clientHeight;
    const room = Math.min(margin, Math.max(0, (height - (bottom - top)) / 2));
    if (top >= seen + room && bottom <= seen + height - room) return;
    if (at !== undefined) scroller.scrollTop = top - height * at;
    else scroller.scrollTop = top < seen + room ? top - room : bottom + room - height;
    this.draw();
  }

  /**
   * The rows there are now. With `moves`, the person sees what became of the
   * ones before: those that are elsewhere go there, the new ones arrive and
   * those that are gone leave; without, they are simply other rows, and
   * nothing is kept of the ones before but `hold`, the row at the top.
   */
  set(rows: readonly R[], { moves, hold }: { readonly moves: boolean; readonly hold: boolean }): void {
    const { scroller, body } = this.#to;
    const top = this.top;
    const before = new Map<string, number>();
    if (moves) for (const key of this.#nodes.keys()) before.set(key, this.topOf(this.indexOf(key)) - scroller.scrollTop);
    this.#rows = rows;
    this.#index = new Map(rows.map((row, index) => [row.key, index]));
    const gone: HTMLElement[] = [];
    for (const [key, node] of this.#nodes) {
      if (this.#index.has(key)) continue;
      this.#nodes.delete(key);
      this.#measuring.unobserve(node);
      if (moves) gone.push(node);
      else node.remove();
    }
    if (!moves) this.#heights.clear();
    this.#stack();
    if (hold && top.key !== null && this.#index.has(top.key)) scroller.scrollTop = this.topOf(this.indexOf(top.key)) - top.offset;
    this.draw();
    if (!moves) return;
    for (const node of gone) {
      node.inert = true;
      const leaving = leave(node);
      if (leaving === undefined) node.remove();
      else void leaving.finished.finally(() => node.remove());
    }
    const style = getComputedStyle(body);
    const duration = Number.parseFloat(style.getPropertyValue("--dh-motion-base")) * 1000 * Number(style.getPropertyValue("--dh-motion-travel"));
    for (const [key, node] of this.#nodes) {
      const was = before.get(key);
      if (was === undefined) {
        // A line only comes into sight as the others make room.
        if (this.#rows[this.indexOf(key)]?.height === undefined || gone.length > 0) arrive(node);
        continue;
      }
      const by = was - (this.topOf(this.indexOf(key)) - scroller.scrollTop);
      if (Math.abs(by) < 1 || !(duration > 0)) continue;
      node.animate([{ transform: `translateY(${String(by)}px)` }, { transform: "none" }], {
        duration,
        easing: style.getPropertyValue("--dh-ease-standard"),
      });
    }
  }

  /** Every row is of another height, or drawn from something else than its `sig` says. */
  redraw(): void {
    this.#heights.clear();
    this.#stack();
    this.draw();
  }

  #stack(): void {
    const { track } = this.#to;
    const tops = new Float64Array(this.#rows.length + 1);
    this.#rows.forEach((row, index) => {
      tops[index + 1] = tops[index]! + (row.height ?? this.#heights.get(row.key) ?? GUESS);
    });
    this.#tops = tops;
    track.style.height = `${String(tops[this.#rows.length]!)}px`;
  }

  /** Draws the rows in sight. */
  draw(): void {
    const { scroller, body } = this.#to;
    const height = scroller.clientHeight;
    if (height === 0) return;
    // A row measured moves those under it, and may bring others into sight.
    for (let again = true; again;) {
      again = false;
      const seen = scroller.scrollTop;
      body.style.transform = `translateY(${String(-seen)}px)`;
      const from = this.at(seen - BEYOND);
      const to = this.at(seen + height + BEYOND);
      const holding = this.keyOf(document.activeElement ?? body);
      for (const [key, node] of this.#nodes) {
        const index = this.indexOf(key);
        if ((index >= from && index <= to) || key === holding) continue;
        this.#nodes.delete(key);
        this.#measuring.unobserve(node);
        node.remove();
      }
      let next: Element | null = body.firstElementChild;
      for (let index = from; index <= to && index < this.#rows.length; index++) {
        const row = this.#rows[index]!;
        const node = this.#nodeOf(row);
        // Kept in their order, which is the order they are read and selected in.
        while (next !== null && !this.#nodes.has(this.#keys.get(next) ?? "")) next = next.nextElementSibling;
        if (node === next) next = next.nextElementSibling;
        else if (!node.contains(document.activeElement) || !node.isConnected) body.insertBefore(node, next);
        node.style.top = `${String(this.topOf(index))}px`;
      }
      const held = holding === null ? -1 : this.indexOf(holding);
      if (held >= 0) this.#nodeOf(this.#rows[held]!).style.top = `${String(this.topOf(held))}px`;
      again = this.#measure();
    }
    this.#to.moved?.();
  }

  #nodeOf(row: R): HTMLElement {
    let node = this.#nodes.get(row.key);
    if (node !== undefined && drawnAs(node, this.#to.sig(row))) return node;
    const made = this.#to.make(row);
    if (node === undefined) node = made;
    else {
      const now = morph(node, made) as HTMLElement;
      if (now !== node) this.#measuring.unobserve(node);
      node = now;
    }
    drawnAs(node, this.#to.sig(row));
    this.#nodes.set(row.key, node);
    this.#keys.set(node, row.key);
    if (row.height === undefined) this.#measuring.observe(node);
    return node;
  }

  /** Takes the heights of the rows drawn that are measured; whether any is another than it was. */
  #measure(): boolean {
    let other = false;
    for (const [key, node] of this.#nodes) {
      if (this.#rows[this.indexOf(key)]?.height !== undefined || !node.isConnected) continue;
      const height = node.offsetHeight;
      if (height === this.#heights.get(key)) continue;
      this.#heights.set(key, height);
      other = true;
    }
    if (other) this.#stack();
    return other;
  }

  #measured(): void {
    const top = this.top;
    if (this.#measure()) this.restore(top);
  }
}
