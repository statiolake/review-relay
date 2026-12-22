/**
 * The colours of a side of a file. They are worked out here, in the part's
 * Worker, because a long file takes a second and more: the frame may start
 * no Worker of its own, and draws and answers presses meanwhile.
 */
import hljs from "highlight.js";
import { COLOURS, type Runs } from "./frame.js";

/** A longer text is left plain. */
const LONGEST = 1024 * 1024;

/** highlight.js's classes, as what DevHub's Editor colours. */
const NAMES: Readonly<Record<string, (typeof COLOURS)[number]>> = {
  comment: "comment",
  quote: "comment",
  keyword: "keyword",
  literal: "number",
  number: "number",
  symbol: "number",
  bullet: "number",
  string: "string",
  "template-string": "string",
  link: "string",
  addition: "string",
  regexp: "escape",
  char: "escape",
  type: "type",
  class: "type",
  built_in: "type",
  title: "function",
  section: "function",
  attr: "property",
  attribute: "property",
  property: "property",
  "selector-attr": "property",
  variable: "variable",
  "template-variable": "variable",
  params: "variable",
  subst: "variable",
  name: "tag",
  tag: "tag",
  "selector-tag": "tag",
  "selector-id": "tag",
  "selector-class": "tag",
  "selector-pseudo": "tag",
  meta: "meta",
  doctag: "meta",
  "template-tag": "meta",
  deletion: "meta",
  operator: "punctuation",
  punctuation: "punctuation",
};

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'" };

function languageOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const ext = (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name).toLowerCase();
  return hljs.getLanguage(ext) === undefined ? undefined : ext;
}

/** The class of a span: `hljs-title class_` is a class's name, and a type. */
function classOf(names: string): number {
  if (/\bclass_/u.test(names)) return COLOURS.indexOf("type");
  const name = /hljs-([\w-]+)/u.exec(names)?.[1] ?? "";
  return Math.max(0, COLOURS.indexOf(NAMES[name] ?? ""));
}

/** Each line's runs; `null` for a file of no known language. Whole, so that a string or a comment over many lines is one. */
export function coloursOf(path: string, text: string): readonly Runs[] | null {
  const language = languageOf(path);
  if (language === undefined || text.length > LONGEST) return null;
  const { value } = hljs.highlight(text, { language, ignoreIllegals: true });
  const lines: number[][] = [];
  let line: number[] = [];
  const open: number[] = [];
  const add = (length: number): void => {
    if (length === 0) return;
    // A span with no colour of its own has that of what it is in.
    const colour = open.findLast((one) => one !== 0) ?? 0;
    if (line.at(-1) === colour) line[line.length - 2]! += length;
    else line.push(length, colour);
  };
  for (const [, names, end, entity, words] of value.matchAll(/<span class="([^"]*)">|(<\/span>)|&([#\w]+);|([^<&]+)/gu)) {
    if (names !== undefined) open.push(classOf(names));
    else if (end !== undefined) open.pop();
    else if (entity !== undefined) add((ENTITIES[entity] ?? `&${entity};`).length);
    else {
      words!.split("\n").forEach((part, index) => {
        if (index > 0) {
          lines.push(line);
          line = [];
        }
        add(part.length);
      });
    }
  }
  lines.push(line);
  return lines;
}
