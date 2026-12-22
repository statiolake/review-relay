/**
 * The colours of the views read, asked of the part once for each: a view is
 * drawn plain until they are here. No DOM.
 */
import type { ViewAnswer, ViewLine } from "../machine/protocol.js";
import type { Runs } from "../ui/frame.js";
import type { Ask } from "./review.js";

/** The runs of a view's lines, by the line; one that has none is plain. */
export type Coloured = ReadonlyMap<ViewLine, Runs>;

export class Colours {
  readonly #ask: Ask;
  readonly #known = new WeakMap<ViewAnswer, Coloured>();
  readonly #reading = new WeakMap<ViewAnswer, Promise<Coloured>>();

  constructor(ask: Ask) {
    this.#ask = ask;
  }

  of(view: ViewAnswer): Coloured | undefined {
    return this.#known.get(view);
  }

  read(view: ViewAnswer): Promise<Coloured> {
    let reading = this.#reading.get(view);
    if (reading === undefined) {
      reading = this.#read(view);
      this.#reading.set(view, reading);
    }
    return reading;
  }

  async #read(view: ViewAnswer): Promise<Coloured> {
    // Each side whole, so that a string or a comment over many lines is one.
    // An unchanged line is on both, and is coloured as the new one.
    const sides = [view.lines.filter((line) => line.k !== "+"), view.lines.filter((line) => line.k !== "-")];
    if (!sides[0]!.some((line) => line.k === "-")) sides.shift();
    const coloured = new Map<ViewLine, Runs>();
    for (const lines of sides) {
      if (lines.length === 0) continue;
      const runs = (await this.#ask("colours", { path: view.path, text: lines.map((line) => line.t).join("\n") })) as readonly Runs[] | null;
      if (runs === null) break;
      if (runs.length !== lines.length) throw new Error(`${view.path}: ${String(runs.length)} lines of colours for ${String(lines.length)}`);
      lines.forEach((line, index) => coloured.set(line, runs[index]!));
    }
    this.#known.set(view, coloured);
    return coloured;
  }
}
