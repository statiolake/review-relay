/**
 * How the page is laid out by its own width. One element is each list,
 * wherever it stands: beside the file, or (`popover`) over it.
 *
 *   one     under 520 px   the list of files or the file, and a bar at the foot
 *   middle  under 900 px   the file; the list beside it from 720 px
 *   wide                   and the comments, while the code keeps the most of the page
 */
import { commentsFit, listFits } from "./bars.js";
import { byId } from "./dom.js";
import { change, keepPlace, state, type Width } from "./state.js";

const widthOf = (px: number): Width => (px < 520 ? "one" : px < 900 ? "middle" : "wide");

function stand(id: string, beside: boolean, over: boolean): void {
  const area = byId(id);
  if (over !== area.hasAttribute("popover")) {
    if (over) area.setAttribute("popover", "");
    else area.removeAttribute("popover");
    area.classList.toggle("dh-float", over);
  }
  area.hidden = !beside && !over;
}

export function layOut(): void {
  const page = byId("page");
  const { width } = state;
  const one = width === "one";
  state.listBeside = !one && listFits() && state.list;
  state.beside = width === "wide" && state.column && commentsFit();
  page.dataset.width = width;
  stand("files", one ? state.level === "files" : state.listBeside, !one && !listFits());
  byId("file").hidden = one && state.level !== "file";
  stand("comments", state.beside, !state.beside);
  byId("files-splitter").hidden = !state.listBeside;
  byId("comments-splitter").hidden = !state.beside;
  byId("files").style.flex = state.listBeside ? `0 0 ${String(state.filesWidth)}px` : "";
  byId("comments").style.flex = state.beside ? `0 0 ${String(state.commentsWidth)}px` : "";
}

export function setUpLayout(): void {
  const page = byId("page");
  state.pixels = page.clientWidth;
  state.width = widthOf(state.pixels);
  new ResizeObserver(() => {
    const pixels = page.clientWidth;
    if (pixels === 0 || pixels === state.pixels) return;
    change(() => {
      const was = state.width;
      state.pixels = pixels;
      state.width = widthOf(pixels);
      // Made one column while a file is read, it is the file that stays.
      if (was !== "one" && state.width === "one" && state.path !== null) state.level = "file";
    });
  }).observe(page);
  const sized = (id: string, name: "filesWidth" | "commentsWidth"): void => {
    byId(id).addEventListener("dh-resize", (event) => {
      change(() => {
        state[name] = Math.round((event as CustomEvent<{ size: number }>).detail.size);
      });
      keepPlace();
    });
  };
  sized("files-splitter", "filesWidth");
  sized("comments-splitter", "commentsWidth");
}
