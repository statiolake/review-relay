/** What DevHub's `/.devhub/parts.js` gives a page (`docs/extensions.md` of DevHub, "The UI parts"). */

/** Plays an element's arrival; `undefined` where nothing is animated. */
export function arrive(element: HTMLElement): Animation | undefined;
/** Plays its leaving: it is taken away when that has `finished`. */
export function leave(element: HTMLElement): Animation | undefined;
