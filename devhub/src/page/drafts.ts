/**
 * The words being written and not sent yet, each kept with its place: going
 * to another line, another file or away from the page never loses them. The
 * `ui` part keeps a copy (`draft`), for the frame drawn anew. No DOM.
 */
import type { Draft, Place } from "../ui/frame.js";

/** How long writing rests before the part is told. */
const TOLD_AFTER = 300;

export function placeKey(place: Place): string {
  return JSON.stringify(
    place.kind === "lines"
      ? ["lines", place.path, place.side, place.start, place.end, place.ask]
      : place.kind === "edit"
        ? ["edit", place.id]
        : ["element"],
  );
}

export class Drafts {
  readonly #kept = new Map<string, Draft>();
  readonly #untold = new Map<string, Place>();
  readonly #tell: (draft: Draft) => void;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** `tell` has the part keep a draft as it is now; one with no text is dropped. */
  constructor(tell: (draft: Draft) => void) {
    this.#tell = tell;
  }

  /** What the part kept of an earlier frame. */
  take(drafts: readonly Draft[]): void {
    for (const draft of drafts) this.#kept.set(placeKey(draft.place), draft);
  }

  get all(): readonly Draft[] {
    return [...this.#kept.values()];
  }

  text(place: Place): string {
    return this.#kept.get(placeKey(place))?.text ?? "";
  }

  write(place: Place, text: string): void {
    const key = placeKey(place);
    if (text === this.text(place)) return;
    if (text.trim() === "") this.#kept.delete(key);
    else this.#kept.set(key, { place, text });
    this.#untold.set(key, place);
    this.#timer ??= setTimeout(() => this.flush(), TOLD_AFTER);
  }

  /** Words that could not be sent, back at their place, before what was written there since. */
  putBack(place: Place, text: string): void {
    const since = this.text(place);
    this.write(place, since === "" ? text : `${text}\n\n${since}`);
  }

  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    for (const place of this.#untold.values()) this.#tell({ place, text: this.text(place) });
    this.#untold.clear();
  }
}
