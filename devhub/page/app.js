'use strict';
// The standalone viewer's page (internal/viewer/assets/app.js), ported into
// DevHub's review: the same panes, drawing, cursor, keys and finder. What
// differs is underneath: the review is asked of the extension's `ui` part
// over DevHub's frame messages (`devhub.post` / `devhub.onMessage`,
// src/ui/frame.ts) instead of the viewer's HTTP API, and its comments are
// DevHub's — messages to the Agent beside the area, pending in a review or
// sent at once — not the core's threads.
//
// This file draws. What there is to draw, what is asked of the part and what
// a press changes before it is answered are the model's (src/page/, bundled
// as model.js: the global ReviewModel), which knows nothing of the DOM.

const CONTEXT = 3; // unchanged lines kept around each change when folding

// App shortcuts use the platform's command key: ⌘ on macOS, Ctrl elsewhere.
// On macOS Ctrl is left to the text system and to the Vim keys.
const MAC = /^Mac/.test(navigator.platform);
const commandKey = event => MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
/** A command key in DevHub's notation: `<D-e>` on macOS, `<C-e>` elsewhere. */
const commandNotation = key => `<${MAC ? 'D' : 'C'}-${key}>`;

const state = {
  ready: false,       // hello answered: the snapshot below is the review as read
  loading: null,      // hello's request while it is out; null once answered or refused
  snapshot: null,     // what is shown (src/page/review.ts, Shown) without its comments and files
  files: [],          // ReviewFile[] of the scope
  diff: null,         // FilesAnswer.diff
  filesError: null,   // the core's refusal of the scope, else null
  unread: true,       // the scope's files are not read yet
  comments: [],
  elements: [],       // ElementComment[]: comments on elements of DevHub's browser's pages
  elementComposer: null, // {kind: 'new', element} | {kind: 'edit', commentId} while writing one
  selected: null,     // path shown in #content
  view: null,         // ViewAnswer for `selected`; null while it is read
  viewKey: null,      // what `view` is of (Review.viewKey), or what is being read
  viewError: null,    // the refusal to read it
  rescoped: false,    // another scope was chosen, and its files are not read yet
  renderedKey: '',    // what #content currently shows
  selection: null,    // {start, end} zero-based new-side lines
  cursor: null,       // zero-based new-side line of the current line
  cursorFold: null,   // data-key of the fold the cursor is on instead of a line
  visual: null,       // anchor line while in visual line mode
  hiddenThreads: new Set(), // comment ids folded away with zc / zm
  openSent: new Set(),      // sent comment ids expanded with zo or Enter
  picker: null,       // {ids, index} while choosing a comment by number
  drag: null,         // {anchor} while selecting with the mouse
  composer: null,     // {kind: 'new'|'edit', ask: 'comment'|'question', line, endLine, commentId}
  pendingTarget: null, // the lines to go to once the file is drawn
  arriving: false,    // the file selected has not been drawn since
  expanded: new Set(), // `${path}\0${itemKey}` of unfolded runs
  closedDirs: new Set(), // folders folded in the tree
  places: new Map(),  // path -> where it was left: {anchor, cursor, cursorFold}
  threadFilter: 'pending',
  pendingRevision: false, // 指定 chosen with no revision written yet
  rows: [],           // the drawn rows the cursor stops on, from the top
  lineRows: new Map(), // zero-based new-side line -> its drawn row
  waitUntil: 0,       // while the next file is read, the one before stays drawn until then
  lineHeight: 20,
};

const $ = selector => document.querySelector(selector);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key === 'style') node.style.cssText = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

// ---- Drawing ----------------------------------------------------------------
// A list is drawn by its items' keys: an item drawn before keeps its node, and
// so its focus, scroll and transitions, and only what differs in it is
// changed. A node outlives what it was drawn from, so its listeners look
// their item up when they run.

/**
 * Draws `items` as the children of `container`: {key, sig, make}, or {key,
 * node} for a node kept elsewhere. An item with the `sig` it was drawn with is
 * left as it is.
 */
function draw(container, items) {
  const keys = new Set(items.map(item => item.key));
  const drawn = new Map();
  for (const node of [...container.childNodes]) {
    if (node.drawnAs && keys.has(node.drawnAs.key)) drawn.set(node.drawnAs.key, node);
    else node.remove();
  }
  let at = container.firstChild;
  for (const item of items) {
    let node = drawn.get(item.key);
    if (item.node) node = item.node;
    else if (!node) node = item.make();
    else if (node.drawnAs.sig !== item.sig) {
      const next = item.make();
      if (node === at) at = node.nextSibling;
      node = morph(node, next);
      if (node.nextSibling === at) at = node;
    }
    node.drawnAs = { key: item.key, sig: item.sig };
    if (node === at) at = at.nextSibling;
    else container.insertBefore(node, at);
  }
}

const sameKind = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName && (a.nodeType !== Node.ELEMENT_NODE
  || (a.classList[0] === b.classList[0] && a.getAttribute('data-action') === b.getAttribute('data-action')));

/** Makes `node` what `next` is, or puts `next` in its place when it is another thing. Answers the one that is there. */
function morph(node, next) {
  if (!sameKind(node, next)) { node.replaceWith(next); return next; }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    if (node.data !== next.data) node.data = next.data;
    return node;
  }
  for (const { name } of [...node.attributes]) if (!next.hasAttribute(name)) node.removeAttribute(name);
  for (const { name, value } of next.attributes) if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  if (node.nodeName === 'INPUT') { node.checked = next.checked; node.indeterminate = next.indeterminate; }
  const children = [...next.childNodes];
  while (node.childNodes.length > children.length) node.lastChild.remove();
  children.forEach((child, i) => { if (node.childNodes[i]) morph(node.childNodes[i], child); else node.append(child); });
  if (node.nodeName === 'SELECT') node.value = next.value;
  return node;
}

// ---- Errors -----------------------------------------------------------------
// Every failure ends up here, through the global handlers: code below never
// catches. The banner stays until the user dismisses it or a newer failure
// replaces it. The part's refusal is its sentence; anything else is a bug of
// this page and is shown with its stack, so the banner says where it broke.
// Each is handled here (`preventDefault`), so DevHub, which says over the
// frame what a frame leaves unhandled, does not say it again.

/** The part's answer to a request it refused: a sentence for the person. */
class Refusal extends Error {}

function showError(error) {
  const text = error instanceof Refusal ? error.message
    : error instanceof Error ? (error.stack || `${error.name}: ${error.message}`)
    : String(error);
  $('#error-text').textContent = text;
  $('#error').hidden = false;
}
window.addEventListener('error', event => {
  event.preventDefault();
  showError(event.error ?? `${event.message} (${event.filename}:${event.lineno}:${event.colno})`);
});
window.addEventListener('unhandledrejection', event => {
  event.preventDefault();
  showError(event.reason);
});
$('#error-close').addEventListener('click', () => { $('#error').hidden = true; });

// ---- The part ---------------------------------------------------------------
// Each request is answered once, with its value or the part's sentence.

const asked = new Map();
let nextAsk = 1;

function api(op, args = {}) {
  const id = nextAsk++;
  return new Promise((resolve, reject) => {
    asked.set(id, { op, resolve, reject });
    devhub.post({ type: 'request', id, op, args });
  });
}

devhub.onMessage(message => {
  if (message.type === 'response') {
    const waiting = asked.get(message.id);
    if (!waiting) throw new Error(`an answer to no request: ${message.id}`);
    asked.delete(message.id);
    if ('error' in message) waiting.reject(new Refusal(message.error));
    else waiting.resolve(message.value);
    return;
  }
  // Before hello's answer: the snapshot, files and theme it carries are
  // newer; a place to show and a sentence wait for it.
  if (!state.ready) {
    if (message.type === 'open' || message.type === 'notice') early.push(message);
    return;
  }
  told(message);
});

const early = [];

function told(message) {
  switch (message.type) {
    case 'snapshot': review.snapshot(message.snapshot); break;
    case 'files': review.files(message); break;
    case 'theme': applyTheme(message.theme); break;
    case 'open': openFile(message.path, { line: message.line - 1, endLine: message.line - 1 }); break;
    case 'notice': toast(message.text); break;
    default: throw new Error(`the review's part told what this page does not know: ${message.type}`);
  }
}

function toast(text) {
  const node = $('#toast');
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, 2400);
}

// Shows a modal and resolves to the value of the chosen button, or null.
// The keyboard drives it without relying on button focus (see dialogKey):
// Enter picks the highlighted choice, y the last (confirming) one, Esc / n
// cancel, arrows and Tab move the highlight. It starts on the last choice.
let openDialog = null;

function dialog(text, choices) {
  $('#modal-text').textContent = text;
  return new Promise(resolve => {
    const options = [{ label: 'やめる', value: null }, ...choices];
    const done = value => {
      openDialog = null;
      $('#modal').hidden = true;
      resolve(value);
    };
    const buttons = options.map(option => el('button', { class: option.class, onclick: () => done(option.value) }, option.label));
    $('#modal .actions').replaceChildren(...buttons);
    openDialog = { options, buttons, index: options.length - 1, done };
    paintDialog();
    $('#modal').hidden = false;
  });
}

function paintDialog() {
  openDialog.buttons.forEach((button, i) => button.classList.toggle('focused', i === openDialog.index));
}

function dialogKey(event) {
  const d = openDialog;
  event.preventDefault();
  if (event.key === 'Enter') d.done(d.options[d.index].value);
  else if (event.key === 'y') d.done(d.options.at(-1).value);
  else if (event.key === 'Escape' || event.key === 'n') d.done(null);
  else if (['ArrowLeft', 'ArrowRight', 'Tab', 'h', 'l'].includes(event.key)) {
    const back = event.key === 'ArrowLeft' || event.key === 'h' || (event.key === 'Tab' && event.shiftKey);
    d.index = (d.index + (back ? -1 : 1) + d.options.length) % d.options.length;
    paintDialog();
  }
}

// ---- Theme and font ---------------------------------------------------------
// The palette's anchors come with the page (DevHub's frame script); the
// theme's roles and the Editor's font come from the part, now and on every
// change.

function applyTheme(theme) {
  const root = document.documentElement;
  root.dataset.kind = theme.kind;
  for (const [role, colour] of Object.entries(theme.roles)) root.style.setProperty(`--role-${role}`, colour);
  if (typeof theme.font?.family !== 'string' || typeof theme.font?.size !== 'number') {
    throw new Error('DevHub did not give the Editor\'s font (ui.theme().font)');
  }
  state.lineHeight = Math.round(theme.font.size * 5 / 3);
  root.style.setProperty('--mono', theme.font.family);
  root.style.setProperty('--mono-size', `${theme.font.size}px`);
  root.style.setProperty('--mono-line', `${state.lineHeight}px`);
}

// ---- Keys in DevHub's notation ---------------------------------------------
// The keys are written as DevHub writes them (`<C-d>`, `]c`, `<D-e>`) and
// drawn as its keycaps are (`Ctrl+D`).

const NAMED_KEYS = { CR: 'Enter', Esc: 'Esc', Space: 'Space', Tab: 'Tab', BS: 'Backspace', Up: '↑', Down: '↓', Left: '←', Right: '→', lt: '<' };
const MODIFIER_KEYS = { C: 'Ctrl', S: 'Shift', A: 'Alt', M: 'Alt', D: 'Cmd' };

function keycap(key) {
  const inner = /^<(.+)>$/.exec(key)?.[1];
  if (inner === undefined) return key;
  const parts = inner.split('-');
  const base = parts.pop();
  const name = NAMED_KEYS[base] ?? (base.length === 1 ? base.toUpperCase() : base);
  return [...parts.map(part => MODIFIER_KEYS[part] ?? part), name].join('+');
}

/** Keycaps for a sequence in DevHub's notation, one `kbd` per key. */
function keycaps(keys) {
  return (keys.match(/<[^>]+>|./g) ?? []).map(key => el('kbd', {}, keycap(key)));
}

const KEYS = [
  [['j', 'k'], '現在行を動かす (回数つき: 5j)'],
  [['gg', 'G', '<C-d>', '<C-u>'], '先頭 / 末尾 / 半ページ'],
  [['{', '}'], '前 / 次のファイル'],
  [['[', ']'], '前 / 次の変更'],
  [['<C-p>', '<C-n>'], '前 / 次のコメント (ファイルをまたぐ。欄の絞り込みに従う)'],
  [['V'], '行を選ぶ'],
  [['a'], '現在行か選んだ範囲にコメント (レビューにまとめるか、単発で送る)'],
  [['A'], '現在行か選んだ範囲について質問 (すぐ送る)'],
  [['e', 'x', 'dd'], '現在行のコメントを編集 (保留中のみ) / 削除 / 削除。候補が複数なら番号で選ぶ'],
  [['zo', 'zc', 'zR', 'zm'], '現在行のコメントを表示 / 隠す (送信済みはまず広げる)、すべて表示 / 隠す。畳んだ行では zo か Enter で開く'],
  [['<Space>'], 'このファイルを確認済みにする / 戻す'],
  [['v'], '確認済みにして次の未確認のファイルへ'],
  [['t'], '確認後に変わったファイル: その変更だけ / すべての変更'],
  [['u'], '未確認のみ / すべて'],
  [['T'], 'ツリー / 一覧'],
  [['o'], 'エディタで開く (現在行)'],
  [['S'], 'レビューを送信'],
  [['C'], 'コメント一覧 (狭いページでは吹き出し、広いページではレビューの欄を出す / 隠す)'],
  [['X'], '確認済みの印を消す'],
  [['R'], '再読込'],
  [['/', commandNotation('f')], 'ファイル内を検索。Enter で確定し、n / p で移動'],
  [[commandNotation('e')], 'ファイルへ移動'],
  [[commandNotation('CR'), '<Esc>'], '送信 / やめる'],
  [['?'], 'このキーの一覧'],
];

function renderKeys() {
  $('#keys').replaceChildren(...KEYS.flatMap(([keys, what]) => [
    el('dt', {}, keys.flatMap((key, i) => [i > 0 ? ' ' : null, ...keycaps(key)])),
    el('dd', {}, what),
  ]));
  for (const kbd of document.querySelectorAll('kbd[data-keys]')) kbd.replaceWith(...keycaps(kbd.dataset.keys));
  // Each button's title says its key, as DevHub's toolbar does.
  for (const button of document.querySelectorAll('[data-key]')) {
    button.title = `${button.title} (${keycaps(button.dataset.key).map(k => k.textContent).join(' ')})`;
  }
}

// ---- Helpers ----------------------------------------------------------------

const roots = () => state.comments;
const commentOf = id => state.comments.find(c => c.id === id);
const threadOf = id => state.comments.filter(c => c.id === id);
const threadState = id => commentOf(id).state;
const STATE_LABEL = { pending: '保留中', sending: '送っています…', sent: '送信済み' };
const KIND_LABEL = { comment: 'コメント', question: '質問' };
/** The list's filter: a narrow page has none, and lists every comment. */
const threadFilter = () => narrow() ? 'all' : state.threadFilter;
const inFilter = root => threadFilter() === 'all' || (root.state === 'sent') === (threadFilter() === 'sent');
/** A comment's lines as the cursor counts them: zero-based, on the new side. */
const lineOf = c => c.start - 1;
const endLineOf = c => c.end - 1;
const lineLabel = c => `${c.side === 'old' ? '削除側 ' : ''}${c.start === c.end ? `L${c.start}` : `L${c.start}–${c.end}`}`;
const isReviewed = file => file?.viewed === 'viewed';
const changedSinceReview = file => file?.viewed === 'changed';
const fileEntry = path => state.files.find(f => f.path === path);
const typing = () => ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName);
const scopeOf = () => state.snapshot.scope;

function formatTime(ms) {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// ---- Loading ----------------------------------------------------------------

const review = new ReviewModel.Review(api, () => { if (state.ready) take(); }, showError);

/** Draws the review as it is now (the model's `shown`): only what differs is drawn anew. */
function take() {
  const shown = review.shown;
  const before = state.snapshot;
  Object.assign(state, {
    snapshot: shown.snapshot, comments: shown.comments, elements: shown.elements,
    files: shown.files, diff: shown.diff, filesError: shown.error, unread: shown.unread,
  });
  if (before && ReviewModel.scopeKey(before.scope) !== ReviewModel.scopeKey(shown.snapshot.scope)) {
    state.rescoped = true;
    state.places.clear();
  }
  // The comment edited may be gone: deleted here, or elsewhere.
  if (state.composer?.kind === 'edit' && !commentOf(state.composer.commentId)) state.composer = null;
  if (state.elementComposer?.kind === 'edit' && !elementOf(state.elementComposer.commentId)) state.elementComposer = null;
  takePicked(shown.snapshot.picked);
  if (document.activeElement !== overall && !overallComposing && overall.value === overallSent) {
    overall.value = overallSent = shown.snapshot.summary;
  }
  renderTools();
  renderTree();
  renderThreads();
  if (!shown.unread) {
    // The file being read stays, unless the scope chosen has not got it.
    const gone = state.rescoped && !fileEntry(state.selected);
    state.rescoped = false;
    if ((state.selected === null || gone) && shown.files.length) { openFile(orderedFiles()[0]?.path ?? shown.files[0].path); return; }
    if (gone) state.selected = null;
  }
  showView();
}

const WAIT = 320; // ms the file before stays drawn while the next is read

/** Draws the file selected as it is now: at once when it was read, else as soon as it is. */
async function showView() {
  const path = state.selected;
  if (path === null) { setView(null, null); return; }
  const key = review.viewKey(path);
  const known = review.view(path);
  if (known && state.arriving && known.lines.length > COLOURED_AT_ONCE) {
    // A long file takes a moment to draw: what was pressed is seen before it.
    state.view = null;
    state.viewKey = key;
    renderHeader();
    await new Promise(resolve => { requestAnimationFrame(() => setTimeout(resolve)); });
    if (state.selected === path && state.viewKey === key && state.view === null) setView(known, key);
    return;
  }
  if (known) { setView(known, key); return; }
  if (state.viewKey === key) { renderHeader(); renderView(); return; } // read, or being read
  const changing = state.view?.path === path;
  state.viewKey = key;
  state.viewError = null;
  if (!changing) {
    // The file before stays a moment, out of reach, rather than a blank.
    state.view = null;
    state.renderedKey = '';
    $('#content').classList.add('waiting');
    $('#content').inert = true;
    clearTimeout(showView.timer);
    state.waitUntil = performance.now() + WAIT;
    showView.timer = setTimeout(() => { state.waitUntil = 0; if (state.view === null) renderView(); }, WAIT);
  }
  renderHeader();
  try {
    const view = await review.readView(path);
    if (state.viewKey === key) setView(view, key);
  } catch (error) {
    if (state.viewKey !== key) return;
    state.viewError = error.message;
    state.view = null;
    renderView();
  }
}

function setView(view, key) {
  clearTimeout(showView.timer);
  state.view = view;
  state.viewKey = key;
  state.viewError = null;
  renderHeader();
  renderView();
  if (!view) return;
  const arriving = state.arriving;
  state.arriving = false;
  if (state.pendingTarget) scrollToPendingTarget();
  else if (arriving) {
    const place = state.places.get(view.path);
    if (place) {
      state.cursor = place.cursor;
      state.cursorFold = place.cursorFold;
      paintSelection();
      restoreAnchor(place.anchor);
    } else jumpToChange(1, true);
  }
  clearTimeout(setView.beside);
  setView.beside = setTimeout(() => review.readBeside(view.path), 150);
}

/** Shows a file; `target`, the lines to go to. Without one, a file seen before is where it was left. */
async function openFile(path, target) {
  if (state.selected !== path) {
    if (state.view) state.places.set(state.view.path, { anchor: captureAnchor(), cursor: state.cursor, cursorFold: state.cursorFold });
    state.selected = path;
    state.arriving = true;
    state.selection = null;
    state.cursor = null;
    state.cursorFold = null;
    state.visual = null;
    // What was being written stays, as a draft at its lines.
    state.composer = null;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) state.closedDirs.delete(path.slice(0, i));
    renderTree();
    renderThreads();
  }
  state.pendingTarget = target ?? null;
  await showView();
}

// ---- Scope, list and toggles (DevHub's) --------------------------------------

function renderTools() {
  const snapshot = state.snapshot;
  const scope = snapshot.scope;
  $('#scope').value = state.pendingRevision ? 'revision' : scope.kind;
  const base = ReviewModel.baseSaid(state.diff, review.shown.choosing);
  $('#base').textContent = base ? `基準 ${base.name}${base.commit && ` (${base.commit})`}` : '';
  $('#base').title = state.diff ? `git diff ${state.diff.args.join(' ')}` : '';
  $('#base').classList.toggle('busy', ['scope', 'chooseBase', 'reread', 'revision'].some(op => review.busy(op)));
  $('#base-how').hidden = !base?.why;
  $('#base-how').textContent = base?.why ?? '';
  draw($('#base-notes'), (base?.notes ?? []).map(note => ({ key: note, make: () => el('p', {}, note) })));
  draw($('#base-others'), (base?.others ?? []).map(one => ({
    key: one.name, sig: JSON.stringify(one),
    make: () => el('button', { type: 'button', class: 'ghost other-base', 'data-base': one.choose, title: `${one.name} を基準にする。このブランチでは次からもこれと比べます`,
      onclick: event => review.chooseBase(event.currentTarget.dataset.base) },
    el('span', { class: 'name' }, one.name), el('span', { class: 'why' }, one.why)),
  })));
  const operation = ReviewModel.operationSaid(review.shown.operation, state.files.filter(file => file.status === 'U').length);
  $('#operation').hidden = operation === null;
  $('#operation').textContent = operation ?? '';
  const revising = scope.kind === 'revision' || state.pendingRevision;
  $('#revision').hidden = !revising;
  if (!revising) sayRevision(null);
  const input = $('#revision-input');
  if (document.activeElement !== input) input.value = scope.kind === 'revision' ? scope.revision : '';
  draw($('#recent'), snapshot.recent.map(one => ({ key: one, make: () => el('option', { value: one }) })));
  $('#forget').hidden = !(scope.kind === 'revision' && snapshot.recent.includes(scope.revision));
  for (const button of document.querySelectorAll('#list-toggle button')) {
    button.classList.toggle('active', button.dataset.list === snapshot.list);
  }
  $('#only-unviewed').classList.toggle('active', snapshot.onlyUnviewed);
  $('#mode').value = snapshot.mode;
  const pending = [...state.comments, ...state.elements].filter(c => c.state === 'pending').length;
  const sending = review.busy('submit');
  const submitLabel = sending ? '送っています…' : pending ? `レビューを送信 (${pending})` : 'レビューを送信';
  for (const button of [$('#submit-review'), $('#header-submit')]) {
    button.textContent = submitLabel;
    button.setAttribute('aria-disabled', String(sending));
  }
  overall.readOnly = sending;
  $('#reread').classList.toggle('busy', review.busy('reread'));
  renderAgent(snapshot);
}

/** What is wrong with the base the person wrote, under where it was written; `null` for nothing. */
function sayRevision(sentence) {
  $('#revision-error').hidden = sentence === null;
  $('#revision-error').textContent = sentence ?? '';
}

/**
 * Where a send goes (送り先): the Agent chosen, as a pill, and with two or
 * more Agents in the Workspace a choice of them (kept by the part, in the
 * Workspace's storage). With none, what to do.
 */
function renderAgent(snapshot) {
  const agents = snapshot.agents;
  const line = [el('span', { class: 'label' }, '送り先')];
  if (agents.length >= 2) line.push(agentChoice(agents, snapshot.agent));
  if (snapshot.agent) line.push(agentPill(snapshot.agent, agents.length >= 2));
  else if (agents.length < 2) line.splice(0, 1, agentPill(null));
  draw($('#agent'), line.map(node => ({ key: node.classList[0], sig: node.outerHTML, make: () => node })));
}

// The Workspace's Agents as DevHub has them now, asked as the pointer comes
// to the line, before the person opens the choice.
$('#agent').addEventListener('pointerenter', () => {
  if (state.ready) review.agents().catch(error => toast(error.message));
});

function agentChoice(agents, chosen) {
  const select = el('select', { class: 'agent-choice', title: '送り先の Agent を選ぶ' },
    ...(chosen ? [] : [el('option', { value: '', selected: true, disabled: true }, '選んでください')]),
    ...agents.map(agent => el('option', { value: agent.id, selected: agent.id === chosen?.id }, agent.name)));
  select.addEventListener('change', () => {
    review.chooseAgent(select.value).catch(error => toast(error.message));
  });
  return select;
}

/**
 * The Agent the review goes to, as a pill (DevHub's chip for a place); with
 * none, the sentence. With its `devhub:` link (a DevHub that has
 * `links.open`) the pill is a link, as DevHub's chips are: a click, Enter or
 * Space has DevHub follow it (`openAgent`), which shows that Agent, reopens
 * it when it was closed, and says so itself when it cannot. Without one it is
 * the same pill, not a link.
 */
function agentPill(agent, chosen = false) {
  if (!agent) return el('span', { class: 'pill missing' }, 'このワークスペースに Agent がいません。Agent を起動してください。');
  // Beside the choice, which names it, the pill is the link alone.
  const content = chosen ? [icon('agent', 12)] : [icon('agent', 12), el('span', { class: 'name' }, agent.name)];
  if (!agent.link) return el('span', { class: 'pill', 'data-agent': agent.id, title: `送り先の Agent: ${agent.name}` }, ...content);
  return el('button', {
    type: 'button',
    role: 'link',
    class: 'pill link',
    'data-agent': agent.id,
    'data-link': agent.link,
    title: `送り先の Agent: ${agent.name} — DevHub で開く`,
    onclick: event => {
      event.preventDefault();
      event.stopPropagation();
      api('openAgent', { id: event.currentTarget.dataset.agent }).catch(error => toast(error.message));
    },
    // Enter and Space are the link's, ahead of the page's keys (which take
    // every plain key, Space included).
    onkeydown: event => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.click();
    },
  }, ...content);
}

$('#scope').addEventListener('change', async event => {
  const kind = event.target.value;
  if (kind !== 'revision') {
    state.pendingRevision = false;
    await review.scope({ kind });
    return;
  }
  const scope = scopeOf();
  if (scope.kind === 'revision') return;
  const revision = state.snapshot.recent[0];
  if (revision === undefined) {
    state.pendingRevision = true;
    renderTools();
    $('#revision-input').focus();
    return;
  }
  await review.scope({ kind, revision });
});
$('#revision-input').addEventListener('input', () => sayRevision(null));
$('#revision-input').addEventListener('keydown', async event => {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
  event.preventDefault();
  const input = event.target;
  if (event.key === 'Enter') {
    const revision = input.value;
    if (review.busy('revision')) return;
    sayRevision(null);
    try {
      await review.revision(revision);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      // Said here, and what was written stays to be mended.
      if (input.value === revision) sayRevision(error.message);
      return;
    }
    // Written on since: that is not decided yet.
    if (input.value !== revision) return;
  }
  sayRevision(null);
  state.pendingRevision = false;
  input.blur();
  renderTools();
});
$('#forget').addEventListener('click', () => review.forget(scopeOf().revision));
for (const button of document.querySelectorAll('#list-toggle button')) {
  button.addEventListener('click', () => review.set('list', button.dataset.list));
}
const toggleList = () => review.set('list', state.snapshot.list === 'tree' ? 'paths' : 'tree');
const toggleOnlyUnviewed = () => review.set('onlyUnviewed', !state.snapshot.onlyUnviewed);
$('#only-unviewed').addEventListener('click', toggleOnlyUnviewed);
$('#reread').addEventListener('click', () => review.reread());
$('#mode').addEventListener('change', event => review.set('mode', event.target.value));

async function clearMarks() {
  if (await dialog('この差分の確認済みの印をすべて消しますか。', [{ label: '消去', value: true, class: 'destructive' }])) {
    await review.clearMarks();
  }
}

// ---- File tree --------------------------------------------------------------

// The list's files from top to bottom; also drives next/previous file.
const orderedFiles = () => ReviewModel.ordered(state.files, state.snapshot);

/** The file `count` listed ones on from the one shown (back, when negative), which need not be listed itself. */
function fileAt(count) {
  const listed = new Set(orderedFiles().map(file => file.path));
  const all = ReviewModel.ordered(state.files, { ...state.snapshot, onlyUnviewed: false });
  const at = all.findIndex(file => file.path === state.selected);
  const on = count > 0 ? all.slice(at + 1) : (at < 0 ? all : all.slice(0, at)).reverse();
  return on.filter(file => listed.has(file.path))[Math.abs(count) - 1];
}

// Every tree row is [indent][twisty][checkbox][name][extras], so names line
// up by depth alone; the indent span alone draws the guides.
function indent(depth) {
  return el('span', { class: 'indent', style: `width:${depth * 16}px` });
}

// A reviewed checkbox for a file, or for a directory covering the files under
// it: checked when all are reviewed, indeterminate when some are.
function reviewBox(done, total, toggle) {
  const box = el('input', {
    type: 'checkbox', tabindex: '-1',
    title: total === 1 ? '確認済み' : `${done} / ${total} 確認済み`,
    onclick: event => event.stopPropagation(),
    onchange: event => toggle(event.target.checked),
  });
  box.checked = done === total;
  box.indeterminate = done > 0 && done < total;
  return box;
}

// A row of the tree: focusable, Enter does what a click does, Space ticks
// its reviewed box.
function treeRow(attrs, ...children) {
  return el('div', {
    ...attrs, role: 'treeitem', tabindex: '0',
    onkeydown: event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Enter') attrs.onclick();
      else event.currentTarget.querySelector('input').click();
    },
  }, ...children);
}

function fileRow({ path, name, depth, file }, threads) {
  const pending = threads.filter(s => s !== 'sent').length;
  return treeRow({
    class: `node file${path === state.selected ? ' selected' : ''}${isReviewed(file) ? ' reviewed' : ''}`,
    'data-path': path,
    title: file.oldPath ? `${file.oldPath} → ${path}` : path,
    onclick: () => openFile(path),
  },
  indent(depth),
  el('span', { class: 'twisty file-icon' }, icon('file', 14)),
  reviewBox(isReviewed(file) ? 1 : 0, 1, checked => review.mark([path], checked)),
  el('span', { class: 'name' }, name),
  threads.length > 0 && el('span', {
    class: `pip ${pending ? 'pending' : 'sent'}`,
    title: `コメント ${threads.length} 件、保留中 ${pending} 件`,
  }, String(threads.length)),
  changedSinceReview(file)
    ? el('span', { class: 'status since-review', title: '確認後に変更あり' }, `${file.status}•`)
    : el('span', { class: `status status-${file.status}`, title: file.untracked ? '未追跡' : STATUS_NAMES[file.status] }, file.status));
}

function dirRow({ path, name, depth, open, files, viewed }) {
  return treeRow({
    class: 'node dir', 'aria-expanded': String(open), 'data-path': `${path}/`,
    onclick: () => { if (!state.closedDirs.delete(path)) state.closedDirs.add(path); renderTree(); },
  },
  indent(depth),
  el('span', { class: `twisty${open ? ' open' : ''}` }, icon('chevron')),
  reviewBox(viewed, files, checked => review.mark(
    ReviewModel.listed(state.files, state.snapshot).filter(file => file.path.startsWith(`${path}/`)).map(file => file.path), checked)),
  el('span', { class: 'name' }, name));
}

function renderTree() {
  const threadsByPath = new Map();
  for (const c of roots()) threadsByPath.set(c.path, [...threadsByPath.get(c.path) ?? [], c.state]);
  const items = ReviewModel.rowsOf(state.files, state.snapshot, state.closedDirs).map(row => {
    const threads = threadsByPath.get(row.path) ?? [];
    return {
      key: `${row.kind} ${row.path}`,
      sig: JSON.stringify([row, row.path === state.selected, threads]),
      make: () => row.kind === 'dir' ? dirRow(row) : fileRow(row, threads),
    };
  });
  if (items.length === 0) {
    const [cls, strong, text] = state.filesError !== null ? ['empty error', null, state.filesError]
      : state.unread ? ['empty', null, '差分を読んでいます…']
        : state.files.length === 0 ? ['empty', '変更はありません', 'この差分は空です。']
          : ['empty', 'すべて確認済み', '未確認のファイルはありません。'];
    items.push({ key: 'empty', sig: text, make: () => el('div', { class: cls }, strong && el('strong', {}, strong), text) });
  }
  draw($('#tree'), items);

  const done = state.files.filter(isReviewed).length;
  const total = state.files.length;
  $('#progress-fill').style.width = total ? `${(done / total) * 100}%` : '0';
  $('#progress-text').textContent = done === total && total > 0 ? 'すべて確認済み' : `${done} / ${total} 確認済み`;
}

// Marks the open file reviewed and opens the next file still to review.
async function markReviewedAndNext() {
  const current = fileEntry(state.selected);
  if (!current) return;
  const files = orderedFiles();
  const index = files.indexOf(current);
  const next = [...files.slice(index + 1), ...files.slice(0, Math.max(index, 0))].find(f => f !== current && !isReviewed(f));
  const marked = review.mark([current.path], true);
  if (next) openFile(next.path);
  else toast('確認するファイルはもうありません。');
  await marked;
}

// Switches a changed-since-review file between those changes and the whole diff.
async function toggleFullDiff() {
  if (!changedSinceReview(fileEntry(state.selected))) { toast('確認後の変更はありません。'); return; }
  await review.set('sinceViewed', !state.snapshot.sinceViewed);
}

// ---- Find in file -----------------------------------------------------------
// Matches are painted with the CSS Custom Highlight API, so they can span the
// syntax-highlighting spans without touching the DOM. Folded lines that match
// are kept visible by keptItems.

const search = { query: '', ranges: [], current: 0, stale: true };

function lineMatchesSearch(line) {
  return search.query !== '' && line.t.toLowerCase().includes(search.query.toLowerCase());
}

function openSearch() {
  $('#search').hidden = false;
  const input = $('#search-input');
  input.focus();
  input.select();
}

function closeSearch() {
  $('#search').hidden = true;
  search.query = '';
  renderView();
  updateSearch();
}

// Recomputes the match ranges from the rendered cells.
function updateSearch() {
  CSS.highlights.delete('search');
  CSS.highlights.delete('search-current');
  search.ranges = [];
  const needle = search.query.toLowerCase();
  if (needle) {
    for (const cell of document.querySelectorAll('#content .row .text')) {
      const nodes = [];
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      let text = '';
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push({ node, start: text.length });
        text += node.data;
      }
      const lower = text.toLowerCase();
      const locate = offset => {
        let i = nodes.length - 1;
        while (i > 0 && nodes[i].start > offset) i--;
        return [nodes[i].node, offset - nodes[i].start];
      };
      for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
        const range = new Range();
        range.setStart(...locate(at));
        range.setEnd(...locate(at + needle.length - 1));
        range.setEnd(range.endContainer, range.endOffset + 1);
        search.ranges.push(range);
      }
    }
  }
  if (search.stale) search.current = Math.min(search.current, Math.max(0, search.ranges.length - 1));
  search.stale = false;
  paintSearch();
}

function paintSearch() {
  const count = $('#search-count');
  count.classList.toggle('none', search.query !== '' && search.ranges.length === 0);
  count.textContent = !search.query ? '' : search.ranges.length ? `${search.current + 1} / ${search.ranges.length}` : '一致なし';
  if (!search.ranges.length) return;
  CSS.highlights.set('search', new Highlight(...search.ranges));
  CSS.highlights.set('search-current', new Highlight(search.ranges[search.current]));
}

function revealCurrentMatch() {
  const range = search.ranges[search.current];
  if (!range) return;
  const content = $('#content');
  const box = range.getBoundingClientRect();
  const view = content.getBoundingClientRect();
  if (box.top < view.top + 40 || box.bottom > view.bottom - 20) {
    content.scrollTop += box.top - view.top - content.clientHeight / 3;
  }
}

function stepSearch(delta) {
  if (!search.ranges.length) { if (search.query) toast(`"${search.query}" は見つかりません`); return; }
  search.current = ((search.current + delta) % search.ranges.length + search.ranges.length) % search.ranges.length;
  paintSearch();
  revealCurrentMatch();
  const row = search.ranges[search.current].startContainer.parentElement.closest('.row[data-line]');
  if (row) setCursor(Number(row.dataset.line), false);
}

$('#search-input').addEventListener('input', event => {
  search.query = event.target.value;
  search.current = 0;
  renderView();
  updateSearch();
  // Start from the first match at or after the current line, like Vim.
  const top = (rowOfLine(state.cursor) ?? $('#content')).getBoundingClientRect().top;
  const below = search.ranges.findIndex(range => range.getBoundingClientRect().top >= top);
  search.current = Math.max(0, below);
  paintSearch();
  revealCurrentMatch();
});
$('#search-input').addEventListener('keydown', event => {
  if (event.isComposing) return;
  // Enter accepts the query and returns to normal mode, where n / p step.
  if (event.key === 'Enter') { event.preventDefault(); event.target.blur(); }
  if (event.key === 'Escape') { event.preventDefault(); closeSearch(); }
});
$('#search-prev').addEventListener('click', () => stepSearch(-1));
$('#search-next').addEventListener('click', () => stepSearch(1));
$('#search-close').addEventListener('click', closeSearch);

// ---- Fuzzy finder -----------------------------------------------------------

const finder = { hits: [], active: 0 };

// Scores `path` against `query` as a subsequence, preferring consecutive
// characters, characters right after a separator, and the file name. Every
// occurrence of the first character is tried as a starting point and the best
// match wins. Returns null when the query is not a subsequence.
function fuzzyMatch(query, path) {
  const needle = query.toLowerCase().replaceAll(' ', '');
  const lower = path.toLowerCase();
  const nameStart = path.lastIndexOf('/') + 1;
  let best = null;
  for (let start = lower.indexOf(needle[0]); start >= 0; start = lower.indexOf(needle[0], start + 1)) {
    const positions = [start];
    let from = start + 1;
    for (const ch of needle.slice(1)) {
      const i = lower.indexOf(ch, from);
      if (i < 0) break;
      positions.push(i);
      from = i + 1;
    }
    if (positions.length < needle.length) break; // later starts cannot do better
    let score = 0;
    positions.forEach((i, k) => {
      score += 1;
      if (k > 0 && i === positions[k - 1] + 1) score += 6;
      if (k > 0) score -= Math.min(i - positions[k - 1] - 1, 6);
      if (i === 0 || '/._-'.includes(path[i - 1])) score += 5;
      if (i >= nameStart) score += 3;
    });
    score -= path.length * 0.02;
    if (!best || score > best.score) best = { score, positions };
  }
  return best;
}

function openFinder() {
  $('#finder').hidden = false;
  $('#finder-input').value = '';
  renderFinder();
  $('#finder-input').focus();
}

function closeFinder() {
  $('#finder').hidden = true;
}

function renderFinder() {
  const query = $('#finder-input').value.trim();
  const files = query ? state.files : orderedFiles();
  finder.hits = files
    .map(file => ({ file, match: query ? fuzzyMatch(query, file.path) : { score: 0, positions: [] } }))
    .filter(hit => hit.match)
    .sort((a, b) => b.match.score - a.match.score)
    .slice(0, 200);
  finder.active = Math.min(finder.active, Math.max(0, finder.hits.length - 1));
  if (!query) finder.active = Math.max(0, finder.hits.findIndex(hit => hit.file.path === state.selected));
  const marked = (text, offset, positions) => {
    const parts = [];
    for (let i = 0; i < text.length; i++) {
      parts.push(positions.has(offset + i) ? el('mark', {}, text[i]) : text[i]);
    }
    return parts;
  };
  $('#finder-list').replaceChildren(...finder.hits.map((hit, index) => {
    const path = hit.file.path;
    const slash = path.lastIndexOf('/');
    const positions = new Set(hit.match.positions);
    return el('div', {
      class: `hit${index === finder.active ? ' active' : ''}`, role: 'option', 'aria-selected': String(index === finder.active),
      onmousemove: () => { if (finder.active !== index) { finder.active = index; renderFinder(); } },
      onclick: () => chooseHit(index),
    },
    el('span', { class: `status status-${hit.file.status}` }, hit.file.status),
    el('span', { class: 'file' }, marked(path.slice(slash + 1), slash + 1, positions)),
    el('span', { class: 'dir' }, marked(path.slice(0, slash + 1), 0, positions)));
  }), ...(finder.hits.length ? [] : [el('div', { class: 'empty' }, '一致するファイルはありません。')]));
  $('#finder-list .hit.active')?.scrollIntoView({ block: 'nearest' });
}

function chooseHit(index) {
  const hit = finder.hits[index];
  if (!hit) return;
  closeFinder();
  openFile(hit.file.path);
}

$('#finder-input').addEventListener('input', () => { finder.active = 0; renderFinder(); });
$('#finder-input').addEventListener('keydown', event => {
  if (event.isComposing) return;
  const move = delta => {
    event.preventDefault();
    finder.active = Math.max(0, Math.min(finder.hits.length - 1, finder.active + delta));
    renderFinder();
  };
  if (event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')) move(1);
  else if (event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')) move(-1);
  else if (event.key === 'Enter') { event.preventDefault(); chooseHit(finder.active); }
  else if (event.key === 'Escape') { event.preventDefault(); closeFinder(); }
});
$('#finder').addEventListener('mousedown', event => {
  if (event.target === event.currentTarget) closeFinder();
});

// ---- File header ------------------------------------------------------------

const STATUS_NAMES = { A: '追加', M: '変更', D: '削除', R: '名前変更', C: 'コピー', T: '種別変更', U: '競合' };

function renderHeader() {
  const path = state.selected ?? '';
  const view = state.view;
  const file = fileEntry(path);
  $('#layout-toggle').hidden = !(view ? view.changed : file);
  for (const toggle of document.querySelectorAll('#layout-toggle button')) {
    toggle.classList.toggle('active', toggle.dataset.layout === state.snapshot.layout);
  }
  const slash = path.lastIndexOf('/');
  $('#crumb-dir').textContent = path.slice(0, slash + 1);
  $('#crumb-name').textContent = path.slice(slash + 1);
  $('#crumb').title = path;

  const code = view?.status ?? file?.status;
  let status = code ? STATUS_NAMES[code] ?? code : view && !view.changed ? '変更なし' : '';
  if (file?.untracked) status = '未追跡';
  if (view?.oldPath) status += ` (${view.oldPath} から)`;
  if (view?.sinceReview) status = '確認した時点からの差分';
  $('#file-status').textContent = status;

  const count = (kind, listed) => view ? view.lines.filter(l => l.k === kind).length : listed;
  const [adds, dels] = [count('+', file?.added), count('-', file?.deleted)];
  draw($('#file-stat'), (view ? view.changed : adds !== undefined)
    ? [['a', `+${adds}`], ['d', `−${dels}`]].map(([cls, text]) => ({ key: cls, sig: text, make: () => el('span', { class: cls }, text) }))
    : []);
  const sinceToggle = $('#since-toggle');
  sinceToggle.hidden = !changedSinceReview(file);
  sinceToggle.classList.toggle('active', !!view?.sinceReview);
  $('#change-nav').hidden = !(view ? view.lines.some(l => l.k !== ' ') : file);
  $('#editor-button').hidden = !path;
}

$('#since-toggle').addEventListener('click', toggleFullDiff);
$('#prev-change').addEventListener('click', () => jumpToChange(-1));
$('#next-change').addEventListener('click', () => jumpToChange(1));
$('#editor-button').addEventListener('click', () => openInEditor());

for (const button of document.querySelectorAll('#layout-toggle button')) {
  button.addEventListener('click', () => review.set('layout', button.dataset.layout));
}

// `o`: the file in the Editor at the current line, else at its first change.
async function openInEditor() {
  const path = state.selected;
  if (!path) return;
  let line = state.cursor === null ? null : state.cursor + 1;
  if (line === null && state.view) {
    const first = state.view.lines.findIndex(l => l.k !== ' ');
    const landing = first < 0 ? undefined : state.view.lines.slice(first).find(l => l.n !== undefined);
    line = landing?.n ?? 1;
  }
  await api('editor', { path, line: line ?? 1 });
}

// ---- Comments panel ---------------------------------------------------------

const sortedComments = () => [...roots()].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start);

/** A row of the comments' lists that acts when pressed: a click, or Enter on it. */
function listRow(attrs, ...children) {
  return el('div', {
    ...attrs, tabindex: '0', role: 'button',
    onkeydown: event => {
      if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
      event.preventDefault();
      event.stopPropagation();
      attrs.onclick();
    },
  }, ...children);
}

const rowAction = (action, title, glyph, act, cls = 'square') => el('button', {
  class: cls, title, 'data-action': action, onclick: event => { event.stopPropagation(); act(); },
}, icon(glyph));
const rowTitle = (label, preview) => el('div', { class: 'title' },
  el('span', { class: 'dot' }, '●'), el('span', { class: 'lines' }, label), el('span', { class: 'preview' }, preview.split('\n')[0]));
const sentWhen = root => `${STATE_LABEL[root.state]}${root.sentAt === undefined ? '' : ` ${formatTime(root.sentAt)}`}`;
const hasEditDraft = id => review.drafts.text({ kind: 'edit', id }) !== '';

/** The comments' rows: what is being written first, then the comments on elements, then those on lines by file. `inPop` for the popover's. */
function commentItems(comments, elements, inPop) {
  const items = [];
  const heads = new Set();
  const head = (key, text, title = text) => {
    if (heads.has(key)) return;
    heads.add(key);
    items.push({ key: `head ${key}`, make: () => el('div', { class: 'group-head', title }, text) });
  };
  const item = inPop ? ' pop-item' : '';
  if (narrow() === inPop && state.elementComposer) items.push({ key: 'element composer', node: elementComposerEl });
  if (inPop || state.threadFilter !== 'sent') {
    for (const { place, text } of review.drafts.all) {
      if (place.kind !== 'lines') continue;
      head('drafts', '下書き (まだ追加していません)');
      items.push({
        key: `draft ${ReviewModel.placeKey(place)}`, sig: text,
        make: () => listRow({ class: `thread-item draft${item}`, title: `${place.path}\n\n${text}`, onclick: () => resumeDraft(place) },
          rowTitle(lineLabel(place), text),
          el('div', { class: 'sub' }, `下書き · ${place.path}`),
          el('div', { class: 'hover-actions' }, rowAction('delete', '下書きを捨てる', 'trash', () => dropDraft(place), 'square danger-text'))),
      });
    }
  }
  for (const root of elements) {
    head('elements', 'ブラウザの要素', 'DevHub のブラウザの要素');
    const edited = hasEditDraft(root.id);
    items.push({ key: `element ${root.id}`, sig: JSON.stringify([root, edited]), make: () => elementRow(root, edited, item) });
  }
  for (const root of comments) {
    head(root.path, root.path);
    const edited = hasEditDraft(root.id);
    items.push({
      key: `comment ${root.id}`, sig: JSON.stringify([root, root.path === state.selected, edited]),
      make: () => commentRow(root, edited, inPop),
    });
    if (inPop && pop.reply === root.id) items.push({ key: 'reply', node: popComposer });
  }
  return items;
}

function commentRow(root, edited, inPop) {
  const { id, path } = root;
  return listRow({
    class: `thread-item${inPop ? ' pop-item' : ''} ${root.state}${path === state.selected ? ' current' : ''}`,
    'data-comment': inPop && id, title: `${STATE_LABEL[root.state]}\n\n${root.body}`,
    onclick: () => inPop ? goToComment(commentOf(id)) : openFile(path, targetOf(commentOf(id))),
  },
  rowTitle(lineLabel(root), root.body),
  el('div', { class: 'sub' }, `${KIND_LABEL[root.kind]} · ${sentWhen(root)}${edited ? ' · 編集の下書きあり' : ''}`),
  !root.arriving && el('div', { class: 'hover-actions' },
    inPop && root.side === 'new' && rowAction('reply', '返信: 同じ行にコメント', 'reply', () => startPopReply(commentOf(id))),
    root.state === 'pending' && rowAction('edit', '編集', 'edit', () => editComment(id)),
    rowAction('delete', '削除', 'trash', () => removeComment(id), 'square danger-text')));
}

/** Edits a comment where it is, its file shown first. */
async function editComment(id) {
  closePop();
  const root = commentOf(id);
  await openFile(root.path, targetOf(root));
  // Another file was opened while this one was read.
  if (state.view?.path === root.path && commentOf(id)) startComposer({ kind: 'edit', commentId: id });
}

/** Goes on with a draft where it was being written. */
async function resumeDraft(place) {
  closePop();
  await openFile(place.path, { line: place.start - 1, endLine: place.end - 1 });
  if (state.view?.path === place.path) startComposer({ kind: 'new', ask: place.ask, line: place.start - 1, endLine: place.end - 1 });
}

async function dropDraft(place) {
  if (!await dialog(`${lineLabel(place)} の下書きを捨てますか。`, [{ label: '捨てる', value: true, class: 'destructive' }])) return;
  review.drafts.write(place, '');
  renderThreads();
  renderView();
}

function renderThreads() {
  const all = [...roots(), ...state.elements];
  const sent = all.filter(root => root.state === 'sent').length;
  const counts = { all: all.length, pending: all.length - sent, sent };
  const count = $('#comments-count');
  count.textContent = counts.all ? String(counts.all) : '';
  count.classList.toggle('pending', counts.pending > 0);
  $('#comments-button').setAttribute('aria-label', `コメント一覧 (${counts.all} 件、保留中 ${counts.pending} 件)`);
  for (const button of document.querySelectorAll('#thread-filter button')) {
    button.classList.toggle('active', button.dataset.filter === state.threadFilter);
    button.querySelector('span').textContent = counts[button.dataset.filter] || '';
  }
  if (pop.reply !== null && !commentOf(pop.reply)) pop.reply = null;
  const inPop = narrow();
  if (inPop && $('#comments-pop').hidden) return;
  const items = commentItems(sortedComments().filter(inFilter), state.elements.filter(inFilter), inPop);
  if (items.length === 0) {
    items.push(counts.all
      ? { key: 'filtered', make: () => el('div', { class: 'empty' }, 'この絞り込みにコメントはありません。') }
      : { key: 'none', make: () => el('div', { class: 'empty' }, el('strong', {}, 'コメントはまだありません'), EMPTY_HINT) });
  }
  const focus = [popText, elementText].map(text => [text, composerFocus(text)]);
  draw($(inPop ? '#pop-list' : '#threads'), items);
  for (const [text, at] of focus) restoreFocus(text, at);
}

const EMPTY_HINT = '行で a を押すか、行番号をクリックしてコメントします。DevHub のブラウザの要素には「要素」から。';

// ---- Comments on elements of DevHub's browser ---------------------------------
// The person picks an element of the page in front of the Workspace's browser
// in DevHub (`pickElement`: DevHub shows its browser, highlights what is under
// the pointer, and answers the element clicked), then writes what to change
// about it here. It goes with the review as the comments on lines do.

/** What an element is, in a line: its tag and what it says. */
const elementLabel = element => `<${element.tag}>${element.text === '' ? '' : ` ${element.text}`}`;
const elementOf = id => state.elements.find(c => c.id === id);

function elementRow(root, edited, item) {
  const { id } = root;
  const edit = () => startElementComposer({ kind: 'edit', commentId: id });
  return listRow({
    class: `thread-item element-item${item} ${root.state}`,
    'data-element': id,
    title: `${STATE_LABEL[root.state]}\n${root.element.url}\n${root.element.selector}\n\n${root.body}`,
    onclick: () => { const now = elementOf(id); if (now.state === 'pending' && !now.arriving) edit(); },
  },
  el('div', { class: 'title' },
    el('span', { class: 'dot' }, '●'),
    el('span', { class: 'lines element-tag' }, `<${root.element.tag}>`),
    el('span', { class: 'preview' }, root.body.split('\n')[0])),
  el('div', { class: 'sub' },
    `要素 · ${sentWhen(root)}${edited ? ' · 編集の下書きあり' : ''} · ${root.element.text || root.element.selector}`),
  !root.arriving && el('div', { class: 'hover-actions' },
    root.state === 'pending' && rowAction('edit', '編集', 'edit', edit),
    rowAction('delete', '削除', 'trash', () => removeComment(id), 'square danger-text')));
}

const elementText = el('textarea', { spellcheck: 'false', placeholder: 'この要素についてエージェントに見てほしいこと' });
const elementComposerEl = el('div', { class: 'composer element-composer' },
  el('div', { class: 'title' }),
  el('div', { class: 'element-where' }),
  elementText,
  el('div', { class: 'actions' },
    el('span', { class: 'hint' }, ...keycaps(commandNotation('CR')), ' で送信 · ', ...keycaps('<Esc>'), ' で閉じる (下書きは残る)'),
    el('button', { class: 'ghost', title: '書いたものを捨てる', onclick: () => dropElementComposer() }, 'やめる'),
    el('button', { class: 'primary', onclick: () => submitElementComposer() })));
elementText.addEventListener('input', () => write(elementPlace(), elementText.value, elementBody()));
elementText.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && commandKey(event)) { event.preventDefault(); submitElementComposer(); }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeElementComposer(); }
});

/** Keeps what is being written at `place`; what the comment says already is nothing written. */
const write = (place, text, said = '') => review.drafts.write(place, text === said ? '' : text);

/** Where the element's composer writes, and what is said there already. */
const elementPlace = (composer = state.elementComposer) => composer.kind === 'new'
  ? { kind: 'element', element: composer.element } : { kind: 'edit', id: composer.commentId };
const elementBody = (composer = state.elementComposer) => composer.kind === 'new' ? '' : elementOf(composer.commentId).body;

function composerFocus(text) {
  return document.activeElement === text ? { start: text.selectionStart, end: text.selectionEnd } : null;
}

function restoreFocus(text, focus) {
  if (!focus || !text.isConnected) return;
  text.focus();
  text.setSelectionRange(focus.start, focus.end);
}

/**
 * Has the person pick an element in DevHub's browser, then write about it.
 * The part keeps what was picked and says it in the snapshot (`picked`),
 * which opens the composer: this page may be drawn anew while DevHub shows
 * its browser.
 */
async function pickElement() {
  const element = await review.pickElement();
  if (element === null) toast('要素は選ばれませんでした。');
}

/** The snapshot's element picked and not written about yet: its composer open, or closed when there is none. */
function takePicked(picked) {
  const composer = state.elementComposer;
  if (picked === null) {
    if (composer?.kind === 'new') state.elementComposer = null;
    return;
  }
  // One composer at a time: a comment being edited keeps it, until another element is picked.
  const taken = JSON.stringify(picked);
  if (composer && takePicked.last === taken) return;
  takePicked.last = taken;
  startElementComposer({ kind: 'new', element: picked });
}

function startElementComposer(composer) {
  const element = composer.kind === 'new' ? composer.element : elementOf(composer.commentId).element;
  state.elementComposer = composer;
  elementComposerEl.querySelector('.title').textContent = composer.kind === 'new'
    ? `要素へのコメント: ${elementLabel(element)}`
    : `要素へのコメントを編集: ${elementLabel(element)}`;
  const where = elementComposerEl.querySelector('.element-where');
  where.textContent = element.url;
  where.title = `${element.url}\n${element.selector}`;
  elementComposerEl.querySelector('.primary').textContent = composer.kind === 'edit'
    ? '保存'
    : state.snapshot.mode === 'review' ? 'レビューに追加' : '単発で送る';
  elementText.value = review.drafts.text(elementPlace()) || elementBody();
  if (narrow() && $('#comments-pop').hidden) openPop();
  document.body.classList.remove('panel-hidden');
  renderThreads();
  elementText.focus();
}

/** Leaves the composer: what is written stays, and so does the element picked, its composer open. */
function closeElementComposer() {
  elementText.blur();
  if (state.elementComposer.kind === 'edit') state.elementComposer = null;
  renderThreads();
}

/** Throws away what is written; the element of a new comment is dropped (the part keeps it until then). */
async function dropElementComposer() {
  const composer = state.elementComposer;
  review.drafts.write(elementPlace(composer), '');
  state.elementComposer = null;
  if (composer.kind === 'new') await review.dropPicked();
  else renderThreads();
}

async function submitElementComposer() {
  const composer = state.elementComposer;
  if (!composer || !elementText.value.trim()) return;
  const place = elementPlace(composer);
  write(place, elementText.value, elementBody(composer));
  state.elementComposer = null;
  const sentTo = await review.submit(place);
  renderThreads();
  if (sentTo !== null) toast(`${sentTo} に送りました。`);
}

$('#pick-element').addEventListener('click', pickElement);

for (const button of document.querySelectorAll('#thread-filter button')) {
  button.addEventListener('click', () => {
    state.threadFilter = button.dataset.filter;
    renderThreads();
  });
}

/** Where a comment is, as openFile's target. */
function targetOf(root) {
  return root.side === 'old'
    ? { old: root.end, line: null, endLine: null, commentId: root.id }
    : { line: lineOf(root), endLine: endLineOf(root), commentId: root.id };
}

// ---- File view --------------------------------------------------------------

/** The files' code drawn, the last shown last: a file gone back to is not drawn anew. */
const bodies = new Map();
const BODIES_KEPT = 4;

function bodyOf(path, mode) {
  let body = bodies.get(path);
  if (body?.mode !== mode) {
    body = el('div', { class: `code ${mode}` });
    body.mode = mode;
  }
  bodies.delete(path);
  bodies.set(path, body);
  if (bodies.size > BODIES_KEPT) bodies.delete(bodies.keys().next().value);
  return body;
}

/** The drafts on `path`'s new side that no composer is open on, by their last line (zero-based). */
function draftsOn(path) {
  const writing = state.composer && ReviewModel.placeKey(placeOf(state.composer));
  const byEnd = new Map();
  for (const { place, text } of review.drafts.all) {
    if (place.kind !== 'lines' || place.path !== path || place.side !== 'new' || ReviewModel.placeKey(place) === writing) continue;
    byEnd.set(place.end - 1, [...byEnd.get(place.end - 1) ?? [], { place, text }]);
  }
  return byEnd;
}

/** A sentence in place of the code: why there is none. */
function drawEmpty(content, cls, ...children) {
  state.rows = [];
  state.lineRows = new Map();
  content.replaceChildren(el('div', { class: `empty big ${cls}` }, ...children));
}

/**
 * How a view's code is laid out: a file with no change in the diff as it is,
 * and one with a single side (added, deleted) in one column whatever the
 * layout chosen, which would leave the other empty.
 */
function layoutOf(view) {
  if (!view.changed) return 'plain';
  return view.lines.some(l => l.n !== undefined) && view.lines.some(l => l.o !== undefined) ? state.snapshot.layout : 'inline';
}

function renderView() {
  const content = $('#content');
  const view = state.view;
  // The next file is being read, and the one before stays a moment.
  if (!view && state.selected && state.viewError === null && performance.now() < state.waitUntil) return;
  const fileComments = view ? state.comments.filter(c => c.path === view.path) : [];
  const drafts = view ? draftsOn(view.path) : new Map();
  const key = JSON.stringify([state.selected, state.viewKey, state.viewError, view?.version, state.snapshot.layout, fileComments, state.composer,
    [...drafts.values()], fileComments.map(root => hasEditDraft(root.id)), [...state.expanded], state.pendingTarget, search.query,
    [...state.hiddenThreads], [...state.openSent], state.picker, state.filesError, state.unread, state.files.length === 0, view && highlighted.has(view)]);
  if (key === state.renderedKey) {
    paintSelection();
    return;
  }
  search.stale = true;
  state.renderedKey = key;
  content.classList.remove('waiting');
  content.inert = false;

  if (!view) {
    if (state.viewError !== null) drawEmpty(content, 'error', state.viewError);
    else if (state.selected) drawEmpty(content, '', '読んでいます…');
    else if (state.filesError !== null) drawEmpty(content, 'error', state.filesError);
    else if (state.unread) drawEmpty(content, '', '差分を読んでいます…');
    else if (state.files.length === 0) drawEmpty(content, '', el('strong', {}, '変更はありません'));
    else drawEmpty(content, '', el('strong', {}, 'ファイルが開いていません'),
      ...keycaps('}'), ' 次のファイル · ', ...keycaps(commandNotation('e')), ' ファイルへ移動 · ', ...keycaps('?'), ' キー');
    return;
  }
  if (view.binary) {
    drawEmpty(content, '', el('strong', {}, 'バイナリファイルです'));
    return;
  }

  const mode = layoutOf(view);
  const body = bodyOf(view.path, mode);
  const anchor = body.isConnected ? captureAnchor() : null;
  const composerFocus = captureComposerFocus();
  let maxLine = 0;
  let maxNumber = 0;
  const oldNumbers = new Set();
  for (const line of view.lines) {
    maxLine = Math.max(maxLine, line.n ?? 0);
    maxNumber = Math.max(maxNumber, line.n ?? 0, line.o ?? 0);
    if (line.o !== undefined && line.n === undefined) oldNumbers.add(line.o);
  }
  body.style.setProperty('--num-w', `${Math.max(3, String(maxNumber).length) + 3}ch`);
  const drawn = [];

  const threadRoots = fileComments;
  const shown = root => !state.hiddenThreads.has(root.id);
  const byEnd = new Map();
  const byOldEnd = new Map();
  const outside = [];
  const marks = new Map(); // zero-based new-side line -> {status, start, end}
  const oldMarks = new Map(); // old-side number -> status
  for (const root of threadRoots) {
    const status = root.state;
    if (root.side === 'old') {
      if (mode === 'plain' || !oldNumbers.has(root.end)) { outside.push(root); continue; }
      if (!byOldEnd.has(root.end)) byOldEnd.set(root.end, []);
      if (shown(root)) byOldEnd.get(root.end).push(root);
      for (let n = root.start; n <= root.end; n++) {
        if (!oldMarks.has(n) || oldMarks.get(n) === 'sent') oldMarks.set(n, status);
      }
      continue;
    }
    if (root.end > maxLine) { outside.push(root); continue; }
    if (!byEnd.has(endLineOf(root))) byEnd.set(endLineOf(root), []);
    if (shown(root)) byEnd.get(endLineOf(root)).push(root);
    for (let line = lineOf(root); line <= endLineOf(root); line++) {
      const mark = marks.get(line) ?? { status, start: false, end: false };
      if (MARK_RANK[status] > MARK_RANK[mark.status]) mark.status = status; // the louder mark wins
      mark.start ||= line === lineOf(root);
      mark.end ||= line === endLineOf(root);
      marks.set(line, mark);
    }
  }
  const threadItem = root => ({
    key: `thread ${root.id}`,
    sig: JSON.stringify([root, state.openSent.has(root.id), state.composer?.commentId === root.id, state.picker, hasEditDraft(root.id)]),
    make: () => renderThread(root),
  });
  const afterNew = line => [
    ...(byEnd.get(line) ?? []).map(threadItem),
    ...(drafts.get(line) ?? []).map(({ place, text }) => ({ key: `draft ${ReviewModel.placeKey(place)}`, sig: text, make: () => draftRow(place, text) })),
    ...(state.composer?.kind === 'new' && state.composer.endLine === line ? [{ key: 'composer', node: composerEl }] : []),
  ];

  const notice = ReviewModel.noticeSaid(view);
  if (notice) drawn.push({ key: 'notice', sig: notice, make: () => el('div', { class: 'notice' }, notice) });
  const syntax = highlightView(view);
  const since = new Set(view.sinceLines ?? []);
  const html = (line, side) => side === 'old' ? syntax?.old.get(line.o) : syntax?.new.get(line.n);
  const code = (cls, line, side) => {
    const cell = el('div', { class: cls });
    if (!line) return cell;
    const coloured = html(line, side);
    if (coloured === undefined) cell.textContent = line.t;
    else cell.innerHTML = coloured;
    return cell;
  };
  const number = line => el('div', { class: `num new ${KIND_CLASS[line.k]}${since.has(line.n) ? ' since' : ''}`, 'data-line': line.n - 1, title: 'この行にコメント (ドラッグで範囲)' }, String(line.n));
  const lineSig = (line, side) => line ? `${line.k}${line.o ?? ''}:${line.n ?? ''}${since.has(line.n) ? '!' : ''}${html(line, side) ?? `\0${line.t}`}` : '';

  const items = mode === 'split'
    ? pairLines(view.lines).map(([left, right]) => ({ left, right, n: right?.n, o: left?.o, changed: left?.k === '-' || right?.k === '+' }))
    : view.lines.map(line => ({ line, n: line.n, o: line.o, changed: line.k !== ' ' }));
  const visible = foldable(view) ? keptItems(items, marks, byOldEnd) : items.map(() => true);

  let previousChanged = false;
  for (let i = 0; i < items.length;) {
    if (!visible[i]) {
      let end = i;
      while (end < items.length && !visible[end]) end++;
      const runKey = `${view.path}\0${itemKey(items[i])}`;
      const count = end - i;
      const foldKey = `f${itemKey(items[i])}`;
      drawn.push({
        key: foldKey, sig: String(count),
        make: () => el('div', {
          class: 'fold', 'data-key': foldKey, 'data-run': runKey,
          onclick: event => expandFold(event.currentTarget),
        }, `変更のない ${count} 行を表示`),
      });
      i = end;
      previousChanged = false;
      continue;
    }
    const item = items[i];
    const start = item.changed && !previousChanged;
    previousChanged = item.changed;
    const deletedOnly = item.n === undefined && item.o !== undefined;
    const mark = deletedOnly ? oldMarks.get(item.o) : item.n ? marks.get(item.n - 1)?.status : undefined;
    drawn.push({
      key: itemKey(item),
      sig: [start, mark, ...(mode === 'split' ? [lineSig(item.left, 'old'), lineSig(item.right, 'new')] : [lineSig(item.line, item.n ? 'new' : 'old')])].join('\n'),
      make: () => {
        const row = mode === 'split' ? splitRow(item.left, item.right, code, number)
          : mode === 'plain' ? plainRow(item.line, code, number) : inlineRow(item.line, code, number);
        if (start) row.classList.add('change-start');
        if (mark) row.dataset.mark = mark;
        return row;
      },
    });
    if (item.n) drawn.push(...afterNew(item.n - 1));
    if (deletedOnly) drawn.push(...(byOldEnd.get(item.o) ?? []).map(threadItem));
    i++;
  }
  if (outside.length) {
    drawn.push({ key: 'outside', make: () => el('div', { class: 'outside-head' }, 'いまの内容の外にあるコメント') }, ...outside.filter(shown).map(threadItem));
  }
  draw(body, drawn);
  if (content.firstChild !== body || content.childNodes.length > 1) content.replaceChildren(body);
  indexRows(body);
  paintSelection();
  if (anchor) restoreAnchor(anchor);
  restoreComposerFocus(composerFocus);
  updateSearch();
  if (!highlighted.has(view)) {
    // A long file's colours come after its text is on screen.
    setTimeout(() => {
      highlighted.set(view, computeHighlight(view));
      if (state.view === view) renderView();
    }, 30);
  }
}

/** The rows drawn, for the cursor and the selection to find them without walking the file. */
function indexRows(body) {
  state.rows = [];
  state.lineRows = new Map();
  let order = 0;
  for (const node of body.children) {
    node.order = order++;
    if (isFold(node)) state.rows.push(node);
    else if (node.dataset.line !== undefined) { state.rows.push(node); state.lineRows.set(Number(node.dataset.line), node); }
  }
}

const MARK_RANK = { sent: 0, sending: 1, pending: 1 };

function foldable(view) {
  return view.changed && view.lines.some(l => l.k !== ' ');
}

const itemKey = item => {
  const line = item.line ?? item.right ?? item.left;
  return item.n ? `n${item.n}` : `o${line.o}`;
};

// Decides which rows of a diff stay visible: changes with some context, and
// every line something points at (comments, selection, composer, navigation).
function keptItems(items, marks, byOldEnd) {
  const pinned = new Set(marks.keys());
  const pin = (start, end) => { for (let line = start; line <= end; line++) pinned.add(line); };
  if (state.selection) pin(state.selection.start, state.selection.end);
  if (state.composer?.kind === 'new') pin(state.composer.line, state.composer.endLine);
  if (state.pendingTarget && state.pendingTarget.line !== null) pin(state.pendingTarget.line, state.pendingTarget.endLine);
  const visible = items.map((item, i) => {
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(items.length - 1, i + CONTEXT); j++) {
      if (items[j].changed) return true;
    }
    if (item.n !== undefined && pinned.has(item.n - 1)) return true;
    if (item.n === undefined && byOldEnd.has(item.o)) return true;
    return [item.line, item.left, item.right].some(line => line && lineMatchesSearch(line));
  });
  // Unfold runs the user expanded, and never hide a run of just one or two.
  for (let i = 0; i < items.length;) {
    if (visible[i]) { i++; continue; }
    let end = i;
    while (end < items.length && !visible[end]) end++;
    if (end - i <= 2 || state.expanded.has(`${state.view.path}\0${itemKey(items[i])}`)) {
      for (let j = i; j < end; j++) visible[j] = true;
    }
    i = end;
  }
  return visible;
}

// ---- Syntax highlighting -----------------------------------------------------
// Each side of the file is highlighted as a whole, so strings and comments that
// span lines are colored correctly, then split back into lines.

const MAX_HIGHLIGHT_CHARS = 512 * 1024;
/** The views coloured. A long one is coloured after it is drawn (renderView). */
const highlighted = new WeakMap();
const COLOURED_AT_ONCE = 600; // lines

function highlightView(view) {
  if (!highlighted.has(view) && view.lines.length <= COLOURED_AT_ONCE) highlighted.set(view, computeHighlight(view));
  return highlighted.get(view);
}

function computeHighlight(view) {
  const name = view.path.slice(view.path.lastIndexOf('/') + 1);
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : name.toLowerCase();
  const language = hljs.getLanguage(ext) ? ext : null;
  if (!language) return null;
  const highlightSide = lines => {
    if (lines.length === 0) return [];
    const text = lines.map(l => l.t).join('\n');
    if (text.length > MAX_HIGHLIGHT_CHARS) return null;
    const html = splitHighlighted(hljs.highlight(text, { language, ignoreIllegals: true }).value);
    if (html.length !== lines.length) throw new Error(`highlighting ${view.path} produced ${html.length} lines for ${lines.length}`);
    return html;
  };
  const oldLines = view.lines.filter(l => l.o);
  const newLines = view.lines.filter(l => l.n);
  const oldHtml = highlightSide(oldLines);
  const newHtml = highlightSide(newLines);
  if (!oldHtml || !newHtml) return null;
  return {
    old: new Map(oldLines.map((l, i) => [l.o, oldHtml[i]])),
    new: new Map(newLines.map((l, i) => [l.n, newHtml[i]])),
  };
}

// Splits highlight.js output into lines, closing the spans that are open at
// each line break and reopening them on the next line.
function splitHighlighted(html) {
  const lines = [];
  const open = [];
  let current = '';
  for (const [, start, end, newline, text] of html.matchAll(/(<span[^>]*>)|(<\/span>)|(\n)|([^<\n]+)/g)) {
    if (start) { open.push(start); current += start; }
    else if (end) { open.pop(); current += end; }
    else if (newline) { lines.push(current + '</span>'.repeat(open.length)); current = open.join(''); }
    else current += text;
  }
  lines.push(current);
  return lines;
}

// Pairs deletions with the additions that follow them for the split layout.
function pairLines(lines) {
  const pairs = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].k === ' ') { pairs.push([lines[i], lines[i]]); i++; continue; }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].k === '-') dels.push(lines[i++]);
    while (i < lines.length && lines[i].k === '+') adds.push(lines[i++]);
    for (let j = 0; j < Math.max(dels.length, adds.length); j++) pairs.push([dels[j], adds[j]]);
  }
  return pairs;
}

// Line icons on a 16px grid, drawn with currentColor. Buttons in the page
// declare theirs with data-icon; everything else calls icon().
const ICONS = {
  chevron: '<path d="M6 3.5 10.5 8 6 12.5"/>',
  file: '<path d="M4 1.75h5.25l3 3v9.5H4z M9 1.75V5h3.25"/>',
  up: '<path d="M3.5 10 8 5.5l4.5 4.5"/>',
  down: '<path d="M3.5 6 8 10.5 12.5 6"/>',
  since: '<circle cx="8" cy="8" r="5.75"/><path d="M8 4.75V8l2.25 1.5"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  help: '<circle cx="8" cy="8" r="6.25"/><path d="M6.25 6.25a1.75 1.75 0 1 1 2.5 1.6c-.5.25-.75.6-.75 1.15v.5"/><circle cx="8" cy="11.5" r=".5" fill="currentColor" stroke="none"/>',
  panel: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5"/><path d="M10 2.75v10.5"/>',
  inline: '<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5"/><path d="M4.5 6h7M4.5 8h7M4.5 10h5"/>',
  split: '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5"/><path d="M8 2.75v10.5M3.75 6h2.5M3.75 8.5h2.5M9.75 6h2.5M9.75 8.5h2.5"/>',
  edit: '<path d="M10.5 2.75 13.25 5.5 6 12.75H3.25V10z M9 4.25 11.75 7"/>',
  trash: '<path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 9h6.3l.6-9M6.75 6.75v4M9.25 6.75v4"/>',
  check: '<path d="m3 8.5 3.25 3.25L13 5"/>',
  reopen: '<path d="M3.25 8a4.75 4.75 0 1 0 1.4-3.36M3.25 2.75v2.5h2.5"/>',
  tree: '<path d="M3 3h4M5 3v8.5h3M5 7h3"/><rect x="8.5" y="5.5" width="4.5" height="3" rx=".75"/><rect x="8.5" y="10" width="4.5" height="3" rx=".75"/>',
  paths: '<path d="M3 4h10M3 8h10M3 12h10"/>',
  editor: '<path d="M9.5 2.75h3.75V6.5M13.25 2.75 7.5 8.5M11.75 9.5v3.75h-9v-9H6.5"/>',
  comments: '<path d="M2.75 3.25h10.5v7.5H8.25l-3 2.5v-2.5h-2.5z"/>',
  pick: '<path d="M6.5 13.25H3.25a.5.5 0 0 1-.5-.5v-9.5a.5.5 0 0 1 .5-.5h9.5a.5.5 0 0 1 .5.5V6.5"/><path d="m8.25 8.25 5 1.75-2.25 1-1 2.25z"/>',
  reply: '<path d="M6.5 4.25 3 7.75l3.5 3.5M3 7.75h6.25A3.75 3.75 0 0 1 13 11.5v.75"/>',
  agent: '<rect x="2.75" y="5" width="10.5" height="8" rx="2"/><path d="M8 5V2.75"/><circle cx="6" cy="9" r=".75" fill="currentColor" stroke="none"/><circle cx="10" cy="9" r=".75" fill="currentColor" stroke="none"/>',
};

function icon(name, size = 16) {
  if (!ICONS[name]) throw new Error(`unknown icon: ${name}`);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('class', 'icon');
  svg.innerHTML = ICONS[name];
  return svg;
}

document.querySelectorAll('button[data-icon]').forEach(button => button.prepend(icon(button.dataset.icon)));

const KIND_CLASS = { '+': 'add', '-': 'del', ' ': '' };

function plainRow(line, code, number) {
  return el('div', { class: 'row', 'data-key': `n${line.n}`, 'data-line': line.n - 1 },
    number(line),
    code('text new-side', line, 'new'));
}

function inlineRow(line, code, number) {
  const cls = KIND_CLASS[line.k];
  return el('div', { class: 'row', 'data-key': line.n ? `n${line.n}` : `o${line.o}`, 'data-line': line.n ? line.n - 1 : null },
    el('div', { class: `num ${cls}${line.n ? '' : ' old-mark'}` }, line.o ? String(line.o) : ''),
    line.n ? number(line) : el('div', { class: `num ${cls}` }),
    el('div', { class: `sign ${cls}` }, line.k === ' ' ? '' : line.k),
    code(`text ${cls} new-side`, line, line.n ? 'new' : 'old'));
}

function splitRow(left, right, code, number) {
  const leftCls = left ? KIND_CLASS[left.k] : 'void';
  const rightCls = right ? KIND_CLASS[right.k] : 'void';
  return el('div', { class: 'row', 'data-key': right?.n ? `n${right.n}` : `o${left.o}`, 'data-line': right?.n ? right.n - 1 : null },
    el('div', { class: `num ${leftCls}${right?.n ? '' : ' old-mark'}` }, left ? String(left.o) : ''),
    code(`text ${leftCls}`, left, 'old'),
    right ? number(right) : el('div', { class: `num ${rightCls}` }),
    code(`text ${rightCls} new-side`, right, 'new'));
}

function renderThread(root) {
  const composer = state.composer;
  const composing = composer?.commentId === root.id;
  const picked = id => state.picker?.ids[state.picker.index] === id;
  const pickNum = id => state.picker?.ids.includes(id) && el('kbd', { class: 'pick-num' }, String(state.picker.ids.indexOf(id) + 1));
  const stateLabel = el('span', { class: `state ${root.state}` },
    STATE_LABEL[root.state], root.sentAt === undefined ? '' : ` ${formatTime(root.sentAt)}`);
  const kind = root.kind === 'question' && el('span', { class: 'kind-question' }, '質問');

  // A sent comment shrinks to one line until it is opened.
  if (root.state === 'sent' && !state.openSent.has(root.id) && !composing) {
    const open = () => { state.openSent.add(root.id); renderView(); };
    return el('div', { class: 'thread sent collapsed', 'data-action': 'open', 'data-root': root.id },
      el('div', {
        class: `thread-head${picked(root.id) ? ' picked' : ''}`, 'data-comment': root.id, title: '開く (zo)',
        tabindex: '0', role: 'button', 'aria-expanded': 'false',
        onclick: open,
        onkeydown: event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); open(); } },
      },
      pickNum(root.id),
      stateLabel,
      kind,
      el('span', {}, lineLabel(root)),
      el('span', { class: 'preview' }, root.body.split('\n')[0])));
  }

  const close = root.state === 'sent' ? () => { state.openSent.delete(root.id); renderView(); } : undefined;
  return el('div', { class: `thread ${root.state}`, 'data-action': root.state === 'sent' ? 'close' : null, 'data-root': root.id },
    el('div', {
      class: 'thread-head',
      onclick: close,
      tabindex: close && '0', role: close && 'button', 'aria-expanded': close && 'true',
      onkeydown: close && (event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); close(); } }),
      title: close && '畳む (zc)',
    },
    stateLabel,
    kind,
    lineLabel(root)),
    el('div', {
      class: `comment${picked(root.id) ? ' picked' : ''}`,
      'data-comment': root.id,
    },
    el('div', {},
      el('div', { class: 'meta' },
        pickNum(root.id),
        el('span', { class: 'author' }, KIND_LABEL[root.kind]),
        !root.arriving && el('span', { class: 'actions' },
          root.side === 'new' && el('button', { class: 'ghost square', title: '返信: 同じ行にコメント', 'data-action': 'reply', onclick: event => { event.stopPropagation(); replyInView(commentOf(root.id)); } }, icon('reply')),
          root.state === 'pending' && el('button', { class: 'ghost square', title: '編集 (e)', 'data-action': 'edit', onclick: event => { event.stopPropagation(); startComposer({ kind: 'edit', commentId: root.id }); } }, icon('edit')),
          el('button', { class: 'ghost square danger-text', title: '削除 (x)', 'data-action': 'delete', onclick: event => { event.stopPropagation(); confirmRemove(commentOf(root.id)); } }, icon('trash')))),
      composing
        ? composerEl
        : el('div', { class: 'body' }, root.body),
      !composing && hasEditDraft(root.id) && el('button', {
        class: 'ghost edit-draft', onclick: () => startComposer({ kind: 'edit', commentId: root.id }),
      }, '編集の下書きがあります。続きを書く'))));
}

/** What was being written on these lines, a line of it: pressed, its composer opens again. */
function draftRow(place, text) {
  const resume = () => startComposer({ kind: 'new', ask: place.ask, line: place.start - 1, endLine: place.end - 1 });
  return el('div', { class: 'thread draft collapsed' },
    el('div', {
      class: 'thread-head', title: '続きを書く', tabindex: '0', role: 'button',
      onclick: resume,
      onkeydown: event => { if (event.key === 'Enter' && event.target === event.currentTarget) { event.preventDefault(); event.stopPropagation(); resume(); } },
    },
    el('span', { class: 'state draft' }, '下書き'),
    el('span', {}, lineLabel(place)),
    el('span', { class: 'preview' }, text.split('\n')[0]),
    rowAction('delete', '下書きを捨てる', 'trash', () => dropDraft(place), 'ghost square danger-text')));
}

// Keeps the row at the top of the viewport in place across re-renders.
function captureAnchor() {
  const content = $('#content');
  const rect = content.getBoundingClientRect();
  const row = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 2)?.closest('.row, .fold');
  if (!row) return { scrollTop: content.scrollTop };
  return { key: row.dataset.key, offset: row.getBoundingClientRect().top - rect.top, scrollTop: content.scrollTop };
}

function restoreAnchor(anchor) {
  const content = $('#content');
  const row = anchor.key && content.querySelector(`[data-key="${anchor.key}"]`);
  if (!row) { content.scrollTop = anchor.scrollTop; return; }
  content.scrollTop += row.getBoundingClientRect().top - content.getBoundingClientRect().top - anchor.offset;
}

function scrollRowIntoView(row, offset = 96) {
  const content = $('#content');
  content.scrollTop += row.getBoundingClientRect().top - content.getBoundingClientRect().top - offset;
}

function scrollToPendingTarget() {
  const target = state.pendingTarget;
  if (!target || !state.view) return;
  state.pendingTarget = null;
  state.visual = null;
  state.selection = null;
  if (target.line === null) {
    // A comment on deleted lines: its last line, where it is drawn.
    const row = $(`#content .row[data-key="o${target.old}"]`);
    if (row) scrollRowIntoView(row, $('#content').clientHeight / 3);
    return;
  }
  setCursor(target.line, false);
  const row = rowOfLine(target.line);
  if (!row) return;
  scrollRowIntoView(row, $('#content').clientHeight / 3);
  for (let line = target.line; line <= target.endLine; line++) {
    const flash = rowOfLine(line);
    if (!flash) continue;
    flash.classList.remove('flash');
    void flash.offsetWidth; // restart the animation
    flash.classList.add('flash');
  }
}

// ---- Cursor -----------------------------------------------------------------
// The cursor stops on rows that have a new side, holding that zero-based line
// like the lines comments attach to, and on folded runs, holding the fold's
// key with no line. Deleted-only rows are skipped.

const cursorRows = () => state.rows;
const rowOfLine = line => state.lineRows.get(line) ?? null;
const isFold = row => row.classList.contains('fold');
const cursorRow = () => state.cursorFold === null ? rowOfLine(state.cursor) : state.rows.find(row => row.dataset.key === state.cursorFold) ?? null;

function setCursorRow(row, reveal = true) {
  if (!isFold(row)) { setCursor(Number(row.dataset.line), reveal); return; }
  state.cursor = null;
  state.cursorFold = row.dataset.key;
  paintSelection();
  if (reveal) revealCursor();
}

// Shows the folded run and keeps the cursor where the fold was, on the first
// revealed line.
function expandFold(fold) {
  const position = cursorRows().indexOf(fold);
  const hadCursor = fold === cursorRow();
  state.expanded.add(fold.dataset.run);
  renderView();
  if (hadCursor) setCursorRow(cursorRows()[position]);
}

function setCursor(line, reveal = true) {
  state.cursor = line;
  state.cursorFold = null;
  if (state.visual !== null) {
    state.selection = { start: Math.min(state.visual, line), end: Math.max(state.visual, line) };
  }
  paintSelection();
  if (reveal) revealCursor();
}

function revealCursor() {
  const row = cursorRow();
  if (!row) return;
  const content = $('#content');
  const box = row.getBoundingClientRect();
  const view = content.getBoundingClientRect();
  const margin = 60;
  if (box.top < view.top + margin) content.scrollTop -= view.top + margin - box.top;
  else if (box.bottom > view.bottom - margin) content.scrollTop += box.bottom - view.bottom + margin;
}

function moveCursor(delta) {
  const rows = cursorRows();
  if (!rows.length) return;
  let i = rows.indexOf(cursorRow());
  if (i < 0) {
    // No cursor yet: start at the first row on screen.
    const top = $('#content').getBoundingClientRect().top;
    i = Math.max(0, rows.findIndex(row => row.getBoundingClientRect().top >= top));
  } else {
    i = Math.max(0, Math.min(rows.length - 1, i + delta));
  }
  setCursorRow(rows[i]);
}

function moveCursorTo(position) {
  const rows = cursorRows();
  if (!rows.length) return;
  setCursorRow(rows[Math.min(position, rows.length - 1)]);
}

// Moves the cursor to the |count|-th next (count > 0) or previous block of
// changed lines; `fromTop` picks the first block of a freshly opened file.
function jumpToChange(count, fromTop = false) {
  const content = $('#content');
  const starts = [...content.querySelectorAll('.row.change-start')];
  let target;
  if (fromTop) {
    target = starts[0];
    if (!target) { content.scrollTop = 0; moveCursorTo(0); return; }
  } else {
    const here = rowOfLine(state.cursor);
    const top = content.getBoundingClientRect().top + 96;
    // Without a cursor, measure from the scroll position.
    const after = here
      ? row => row.order > here.order
      : row => row.getBoundingClientRect().top > top + 4;
    const candidates = count > 0 ? starts.filter(after) : starts.filter(row => !after(row) && row !== here).reverse();
    target = candidates[Math.min(Math.abs(count), candidates.length) - 1];
    if (!target) { toast(count > 0 ? 'この先に変更はありません。' : 'この前に変更はありません。'); return; }
  }
  scrollRowIntoView(target);
  // A block may start with deleted lines; the cursor goes to its first new-side line.
  const landing = state.rows.find(row => row.order >= target.order && !isFold(row));
  if (landing) setCursor(Number(landing.dataset.line), false);
}

// Comments in the panel's current filter, in path and line order.
function navigableThreads() {
  return roots()
    .filter(inFilter)
    .sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start);
}

// Jumps to the next (+1) or previous (-1) comment across files, wrapping.
function jumpToThread(direction) {
  const threads = navigableThreads();
  if (!threads.length) { toast(threadFilter() === 'all' ? 'コメントはありません。' : `${STATE_LABEL[threadFilter()]}のコメントはありません。`); return; }
  const path = state.selected ?? '';
  const line = state.cursor ?? -1;
  const compare = t => t.path.localeCompare(path) || lineOf(t) - line;
  let target = direction > 0 ? threads.find(t => compare(t) > 0) : threads.findLast(t => compare(t) < 0);
  if (!target) {
    target = direction > 0 ? threads[0] : threads.at(-1);
    toast(direction > 0 ? '最初のコメントに戻りました。' : '最後のコメントに戻りました。');
  }
  state.hiddenThreads.delete(target.id);
  openFile(target.path, targetOf(target));
}

// The new-side comments covering the cursor line, outermost first.
function threadsAtCursor() {
  if (state.cursor === null || !state.view) return [];
  const hits = roots().filter(root => root.path === state.view.path && root.side === 'new'
    && lineOf(root) <= state.cursor && state.cursor <= endLineOf(root));
  if (!hits.length) toast('この行にコメントはありません。');
  return hits.sort((a, b) => a.start - b.start || b.end - a.end);
}

// zo / zc open or close a comment on the current line; zR / zm all of them.
async function foldThreads(key) {
  if (key === 'm') { roots().forEach(root => state.hiddenThreads.add(root.id)); state.openSent.clear(); }
  else if (key === 'R') state.hiddenThreads.clear();
  else {
    const root = await chooseThread(key === 'o' ? '表示する' : '隠す');
    if (!root) return;
    // A sent comment opens from hidden to collapsed to expanded, and
    // closes the other way.
    if (key === 'o') {
      if (!state.hiddenThreads.delete(root.id) && root.state === 'sent') state.openSent.add(root.id);
    } else if (!state.openSent.delete(root.id)) state.hiddenThreads.add(root.id);
  }
  renderView();
}

// ---- Choosing (dd, x, e, zo, zc) --------------------------------------------
// When the current line has several comments, they get numbers: press one,
// or move with j / k and press Enter. A lone candidate is taken directly.

let pickerResolve = null;

function choose(comments, prompt) {
  if (comments.length <= 1) return Promise.resolve(comments[0] || null);
  comments.forEach(comment => state.hiddenThreads.delete(comment.id));
  renderView();
  // Number in screen order so 1 is the topmost candidate.
  const shown = [...document.querySelectorAll('#content [data-comment]')].map(node => Number(node.dataset.comment));
  const ids = comments.map(comment => comment.id).sort((a, b) => shown.indexOf(a) - shown.indexOf(b));
  if (ids.some(id => !shown.includes(id))) throw new Error(`choice not on screen: ${ids}`);
  state.picker = { ids, index: ids.length - 1 };
  renderView();
  $(`#content [data-comment="${ids[0]}"]`)?.scrollIntoView({ block: 'nearest' });
  toast(`${prompt}コメント: 1–${comments.length}、j / k と Enter、Esc でやめる`);
  return new Promise(resolve => {
    pickerResolve = id => resolve(comments.find(comment => comment.id === id) || null);
  });
}

function chooseThread(verb) {
  return choose(threadsAtCursor(), verb);
}

function pickerKey(event) {
  const picker = state.picker;
  event.preventDefault();
  let chosen;
  if (/^[1-9]$/.test(event.key) && Number(event.key) <= picker.ids.length) chosen = picker.ids[Number(event.key) - 1];
  else if (event.key === 'Enter') chosen = picker.ids[picker.index];
  else if (event.key === 'Escape') chosen = null;
  else {
    if (event.key === 'j' || event.key === 'ArrowDown') picker.index = Math.min(picker.ids.length - 1, picker.index + 1);
    else if (event.key === 'k' || event.key === 'ArrowUp') picker.index = Math.max(0, picker.index - 1);
    else return;
    state.picker = { ...picker };
    renderView();
    return;
  }
  state.picker = null;
  renderView();
  const resolve = pickerResolve;
  pickerResolve = null;
  resolve(chosen);
}

async function editAtCursor() {
  const comment = await chooseThread('編集する');
  if (!comment) return;
  if (comment.state !== 'pending') { toast('送信済みのコメントは編集できません。'); return; }
  state.hiddenThreads.delete(comment.id);
  startComposer({ kind: 'edit', commentId: comment.id });
}

async function deleteAtCursor() {
  const comment = await chooseThread('削除する');
  if (comment) await confirmRemove(comment);
}

async function confirmRemove(comment) {
  const what = `${lineLabel(comment)} の${STATE_LABEL[comment.state]}の${KIND_LABEL[comment.kind]}`;
  if (await dialog(`${what}を削除しますか。`, [{ label: '削除', value: true, class: 'destructive' }])) await removeComment(comment.id);
}

// ---- Line selection ---------------------------------------------------------

const painted = { selected: new Set(), cursor: null };

/** Draws the cursor and the selection where they are now; only the rows that differ are touched. */
function paintSelection() {
  const selected = new Set();
  if (state.selection) {
    for (let line = state.selection.start; line <= state.selection.end; line++) {
      const row = rowOfLine(line);
      if (row) selected.add(row);
    }
  }
  for (const row of painted.selected) if (!selected.has(row)) row.classList.remove('selected');
  for (const row of selected) row.classList.add('selected');
  const cursor = cursorRow();
  if (painted.cursor !== cursor) painted.cursor?.classList.remove('cursor');
  cursor?.classList.add('cursor');
  Object.assign(painted, { selected, cursor });
}

$('#content').addEventListener('mousedown', event => {
  const num = event.target.closest('.num.new');
  if (!num || event.button !== 0) return;
  event.preventDefault();
  const line = Number(num.dataset.line);
  const anchor = event.shiftKey && state.selection ? state.selection.start : line;
  state.drag = { anchor };
  state.cursor = line;
  state.cursorFold = null;
  state.selection = { start: Math.min(anchor, line), end: Math.max(anchor, line) };
  paintSelection();
});

$('#content').addEventListener('mouseover', event => {
  if (!state.drag) return;
  const row = event.target.closest('.row[data-line]');
  if (!row) return;
  const line = Number(row.dataset.line);
  state.selection = { start: Math.min(state.drag.anchor, line), end: Math.max(state.drag.anchor, line) };
  paintSelection();
});

// Clicking code moves the cursor there.
$('#content').addEventListener('click', event => {
  if (event.target.closest('.num.new, .thread, .composer')) return;
  const row = event.target.closest('.row[data-line]');
  if (row) setCursor(Number(row.dataset.line), false);
});

document.addEventListener('mouseup', () => {
  if (!state.drag) return;
  state.drag = null;
  startComposer({ kind: 'new', ask: 'comment', line: state.selection.start, endLine: state.selection.end });
});

// ---- Composer ---------------------------------------------------------------
// One composer exists at a time. Its DOM node is reused across re-renders so
// that live updates never lose what the user is typing.

const composerEl = el('div', { class: 'composer' },
  el('div', { class: 'title' }),
  el('textarea', { spellcheck: 'false' }),
  el('div', { class: 'actions' },
    el('span', { class: 'hint' }, ...keycaps(commandNotation('CR')), ' で送信 · ', ...keycaps('<Esc>'), ' で閉じる (下書きは残る)'),
    el('button', { class: 'ghost', title: '書いたものを捨てる', onclick: () => dropComposer() }, 'やめる'),
    el('button', { class: 'primary', onclick: () => submitComposer() }, 'コメント')));
const composerText = composerEl.querySelector('textarea');

composerText.addEventListener('input', () => write(placeOf(state.composer), composerText.value, bodyAt(state.composer)));
composerText.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && commandKey(event)) { event.preventDefault(); submitComposer(); }
  if (event.key === 'Escape') { event.preventDefault(); closeComposer(); }
});

/** Where a composer writes, and what is said there already. */
const placeOf = composer => composer.kind === 'edit'
  ? { kind: 'edit', id: composer.commentId }
  : { kind: 'lines', path: state.selected, side: 'new', start: composer.line + 1, end: composer.endLine + 1, ask: composer.ask };
const bodyAt = composer => composer.kind === 'edit' ? commentOf(composer.commentId).body : '';

// The words written elsewhere stay there, as a draft; those of this place are
// gone on with.
function startComposer(composer) {
  state.composer = composer;
  const title = composerEl.querySelector('.title');
  const submit = composerEl.querySelector('.primary');
  composerEl.classList.toggle('new', composer.kind === 'new');
  title.hidden = composer.kind !== 'new';
  if (composer.kind === 'new') {
    const range = composer.line === composer.endLine ? `L${composer.line + 1}` : `L${composer.line + 1}–${composer.endLine + 1}`;
    const question = composer.ask === 'question';
    title.textContent = `${range} への${question ? '質問' : composer.replyTo !== undefined ? '返信' : 'コメント'}`;
    composerText.placeholder = question ? 'この範囲について聞きたいこと' : 'エージェントに見てほしいこと';
    submit.textContent = question ? '質問を送る' : state.snapshot.mode === 'review' ? 'レビューに追加' : '単発で送る';
  } else {
    submit.textContent = '保存';
    composerText.placeholder = '';
  }
  composerText.value = review.drafts.text(placeOf(composer)) || bodyAt(composer);
  renderView();
  renderThreads();
  composerText.focus();
}

/** Closes the composer; what is written stays there as a draft. */
function closeComposer() {
  if (state.composer?.kind === 'new') state.selection = null;
  state.visual = null;
  state.composer = null;
  composerText.blur();
  renderView();
  renderThreads();
}

/** Closes the composer and throws away what is written. */
function dropComposer() {
  review.drafts.write(placeOf(state.composer), '');
  closeComposer();
}

async function submitComposer() {
  const composer = state.composer;
  if (!composer || !composerText.value.trim()) return;
  const place = placeOf(composer);
  const { view } = state;
  write(place, composerText.value, bodyAt(composer));
  // Nothing written over the comment edited is only closed.
  closeComposer();
  const sentTo = await review.submit(place, view);
  if (sentTo !== null) toast(`${sentTo} に送りました。`);
}

function captureComposerFocus() {
  if (document.activeElement !== composerText) return null;
  return { start: composerText.selectionStart, end: composerText.selectionEnd };
}

function restoreComposerFocus(focus) {
  if (!focus || !composerEl.isConnected) return;
  composerText.focus();
  composerText.setSelectionRange(focus.start, focus.end);
}

/** A reply in the code: a new comment on the same lines, its composer under them. */
function replyInView(root) {
  state.visual = null;
  state.selection = { start: lineOf(root), end: endLineOf(root) };
  startComposer({ kind: 'new', ask: 'comment', line: lineOf(root), endLine: endLineOf(root), replyTo: root.id });
}

async function removeComment(id) {
  await review.remove(id);
}

// ---- Review panel -----------------------------------------------------------

let overallSent = '';
let overallTimer;
let overallComposing = false;
const overall = $('#overall');

async function sendOverall() {
  clearTimeout(overallTimer);
  if (overallComposing || overall.value === overallSent) return;
  const value = overall.value;
  await api('summary', { text: value });
  overallSent = value;
}
function scheduleOverall() {
  clearTimeout(overallTimer);
  if (!overallComposing) overallTimer = setTimeout(sendOverall, 300);
}
overall.addEventListener('input', scheduleOverall);
overall.addEventListener('compositionstart', () => { overallComposing = true; clearTimeout(overallTimer); });
overall.addEventListener('compositionend', () => { overallComposing = false; scheduleOverall(); });
overall.addEventListener('blur', sendOverall);

async function submitReview() {
  if (review.busy('submit')) return;
  clearTimeout(overallTimer);
  const agent = await review.send(overall.value);
  overall.value = overallSent = '';
  toast(`${agent} にレビューを送りました。`);
}

$('#submit-review').addEventListener('click', submitReview);
$('#clear-review').addEventListener('click', async () => {
  const choice = await dialog('どれを消しますか。消したコメントは戻せません。', [
    { label: '確認済みの印', value: 'marks' },
    { label: 'コメントをすべて', value: 'comments', class: 'destructive' },
  ]);
  if (choice === 'marks') await review.clearMarks();
  if (choice === 'comments') await review.removeAll();
});

// ---- Chrome & keyboard ------------------------------------------------------

$('#panel-button').addEventListener('click', () => document.body.classList.toggle('panel-hidden'));
$('#header-submit').addEventListener('click', submitReview);

// ---- A narrow page: the comments' popover -------------------------------------
// Below the page width style.css names (its `@container page`), the review's
// column is not drawn: レビューを送信 and the comments' button are in the
// header, and the comments a popover from that button, its arrow pointing up
// at it. Clicking a comment goes to it; replying to one (a new comment on the
// same lines) is done in the popover or in the code. The column's overall
// comment, how comments are sent and the Agent move into the popover while
// the page is narrow.

/** Whether the page is narrow: style.css shows the header's actions then, and only then. */
const narrow = () => getComputedStyle($('#review-actions')).display !== 'none';

const pop = { reply: null }; // the comment id replied to in the popover

const popText = el('textarea', { spellcheck: 'false', placeholder: 'エージェントに見てほしいこと' });
const popComposer = el('div', { class: 'composer pop-composer' },
  el('div', { class: 'title' }),
  popText,
  el('div', { class: 'actions' },
    el('span', { class: 'hint' }, ...keycaps(commandNotation('CR')), ' で送信'),
    el('button', { class: 'ghost', title: '書いたものを捨てる', onclick: () => dropPopReply() }, 'やめる'),
    el('button', { class: 'primary', onclick: () => submitPopReply() })));
popText.addEventListener('input', () => review.drafts.write(replyPlace(), popText.value));
popText.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && commandKey(event)) { event.preventDefault(); submitPopReply(); }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePopReply(); }
});

/** Where a reply in the popover is written: a comment on the lines of the one replied to. */
function replyPlace() {
  const { path, side, start, end } = commentOf(pop.reply);
  return { kind: 'lines', path, side, start, end, ask: 'comment' };
}

/** Puts the popover under its button, the arrow at the button's middle, inside the page. */
function placePop() {
  const node = $('#comments-pop');
  const button = $('#comments-button').getBoundingClientRect();
  const page = document.documentElement;
  const width = Math.min(380, page.clientWidth - 16);
  const middle = button.left + button.width / 2;
  const left = Math.max(8, Math.min(middle - width + 28, page.clientWidth - width - 8));
  const top = button.bottom + 8;
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  node.style.width = `${width}px`;
  node.style.maxHeight = `${Math.max(120, page.clientHeight - top - 8)}px`;
  node.style.setProperty('--arrow-x', `${Math.max(12, Math.min(middle - left, width - 12))}px`);
}

function openPop() {
  $('#comments-pop').hidden = false;
  $('#comments-button').setAttribute('aria-expanded', 'true');
  $('#comments-button').classList.add('active');
  renderThreads();
  placePop();
  ($('#pop-list .pop-item') ?? $('#comments-pop')).focus();
}

function closePop() {
  if ($('#comments-pop').hidden) return;
  // What is being written stays: a reply as a draft, an element's comment in its composer.
  pop.reply = null;
  $('#comments-pop').hidden = true;
  $('#comments-button').setAttribute('aria-expanded', 'false');
  $('#comments-button').classList.remove('active');
}

const togglePop = () => { if ($('#comments-pop').hidden) openPop(); else closePop(); };

/** Goes to a comment from the popover: its file at its lines, the comment shown. */
async function goToComment(root) {
  closePop();
  state.hiddenThreads.delete(root.id);
  if (root.state === 'sent') state.openSent.add(root.id);
  await openFile(root.path, targetOf(root));
}

function startPopReply(root) {
  pop.reply = root.id;
  popText.value = review.drafts.text(replyPlace());
  popComposer.querySelector('.title').textContent = `${lineLabel(root)} への返信`;
  popComposer.querySelector('.primary').textContent = state.snapshot.mode === 'review' ? 'レビューに追加' : '単発で送る';
  renderThreads();
  popText.focus();
}

/** Closes the reply; what is written stays as a draft. */
function closePopReply() {
  pop.reply = null;
  renderThreads();
  $('#pop-list .pop-item')?.focus();
}

function dropPopReply() {
  review.drafts.write(replyPlace(), '');
  closePopReply();
}

async function submitPopReply() {
  if (pop.reply === null || !popText.value.trim()) return;
  const place = replyPlace();
  review.drafts.write(place, popText.value);
  pop.reply = null;
  const sentTo = await review.submit(place, state.view ?? undefined);
  if (sentTo !== null) toast(`${sentTo} に送りました。`);
}

/** Keys while the popover is open: Esc closes it, j / k (and the arrows) move between comments. */
function popKey(event) {
  if (event.target === popText || event.target === elementText || (typing() && event.key !== 'Escape')) return false;
  if (event.key === 'Escape') {
    event.preventDefault();
    closePop();
    $('#comments-button').focus();
    return true;
  }
  const step = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[event.key];
  if (step === undefined || event.ctrlKey || event.metaKey || event.altKey) return false;
  event.preventDefault();
  const items = [...document.querySelectorAll('#pop-list .pop-item')];
  const at = items.indexOf(document.activeElement);
  items[Math.max(0, Math.min(items.length - 1, at < 0 ? 0 : at + step))]?.focus();
  return true;
}

$('#comments-button').addEventListener('click', togglePop);
document.addEventListener('mousedown', event => {
  if ($('#comments-pop').hidden || !(event.target instanceof Element)) return;
  if (event.target.closest('#comments-pop, #comments-button, .overlay')) return;
  closePop();
});

/** The column's controls go into the popover while the page is narrow, and back. */
function placeReview() {
  const isNarrow = narrow();
  if (isNarrow === placeReview.narrow) return;
  placeReview.narrow = isNarrow;
  if (isNarrow) {
    $('#pop-agent').append($('#agent'));
    $('#pop-foot').append($('#overall'), $('#panel-foot'));
  } else {
    closePop();
    $('#panel').append($('#overall'), $('#panel-foot'), $('#agent'));
  }
  if (state.ready) renderThreads();
}

new ResizeObserver(() => {
  placeReview();
  if (!$('#comments-pop').hidden) placePop();
}).observe(document.body);
$('#help-button').addEventListener('click', () => { $('#help').hidden = false; });
$('#help-close').addEventListener('click', () => { $('#help').hidden = true; });
$('#help').addEventListener('mousedown', event => {
  if (event.target === event.currentTarget) event.currentTarget.hidden = true;
});

function setPaneWidth(left, width) {
  document.documentElement.style.setProperty(left ? '--left-w' : '--right-w', `${Math.max(200, Math.min(width, window.innerWidth / 2))}px`);
}

for (const resizer of document.querySelectorAll('.resizer')) {
  const left = resizer.dataset.side === 'left';
  resizer.addEventListener('mousedown', event => {
    event.preventDefault();
    resizer.classList.add('active');
    const move = e => setPaneWidth(left, left ? e.clientX : window.innerWidth - e.clientX);
    const up = () => {
      resizer.classList.remove('active');
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  // From the keyboard: the arrows move the edge.
  resizer.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const pane = left ? $('#files') : $('#panel');
    const wider = (event.key === 'ArrowRight') === left;
    setPaneWidth(left, pane.getBoundingClientRect().width + (wider ? 16 : -16));
  });
}

// Keys a focused control takes itself: Enter and Space on a button, a
// select, a checkbox, a tree row or a list item.
function controlKey(event) {
  const target = event.target;
  if (!(target instanceof Element) || !['Enter', ' '].includes(event.key)) return false;
  return target.matches('button, select, input[type=checkbox], [role=treeitem], [role=button], .resizer');
}

// Vim-like normal mode. A count prefix repeats motions (5j); two-key
// commands (gg, dd) must be completed within a short delay.
const keys = { count: '', pending: null, pendingAt: 0 };

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('#help').hidden) { $('#help').hidden = true; return; }
  if (commandKey(event) && event.key.toLowerCase() === 'e') { event.preventDefault(); openFinder(); return; }
  if (commandKey(event) && event.key.toLowerCase() === 'f') { event.preventDefault(); openSearch(); return; }
  if (openDialog) { dialogKey(event); return; }
  if (state.picker) { pickerKey(event); return; }
  if (!$('#comments-pop').hidden && popKey(event)) return;
  if (!state.ready || !$('#finder').hidden || typing() || controlKey(event) || event.metaKey || event.altKey) return;
  if (event.ctrlKey) {
    if (event.key === 'n' || event.key === 'p') {
      event.preventDefault();
      jumpToThread(event.key === 'n' ? 1 : -1);
    }
    if (event.key === 'd' || event.key === 'u') {
      event.preventDefault();
      moveCursor((event.key === 'd' ? 1 : -1) * Math.max(1, Math.floor($('#content').clientHeight / 2 / state.lineHeight)));
    }
    return;
  }

  // Every plain key is consumed here; keys with native behavior worth keeping
  // (arrows, Tab, ...) pass through.
  if (event.key.length === 1 || event.key === 'Escape') event.preventDefault();
  if (/^[0-9]$/.test(event.key) && !(event.key === '0' && keys.count === '')) {
    keys.count += event.key;
    return;
  }
  const count = Math.max(1, Number(keys.count || '1'));
  keys.count = '';
  const pending = Date.now() - keys.pendingAt < 800 ? keys.pending : null;
  keys.pending = null;

  const current = fileEntry(state.selected);
  switch (event.key) {
    case 'j': moveCursor(count); break;
    case 'k': moveCursor(-count); break;
    case 'G': moveCursorTo(Infinity); break;
    case 'g':
      if (pending === 'g') moveCursorTo(0);
      else { keys.pending = 'g'; keys.pendingAt = Date.now(); }
      break;
    case '}':
    case '{': {
      const next = fileAt(event.key === '}' ? count : -count);
      if (next) openFile(next.path);
      break;
    }
    case ']': jumpToChange(count); break;
    case '[': jumpToChange(-count); break;
    case 'n': stepSearch(count); break;
    case 'p':
    case 'N': stepSearch(-count); break;
    case 'V':
      if (state.cursor === null) break;
      state.visual = state.visual === null ? state.cursor : null;
      state.selection = state.visual === null ? null : { start: state.cursor, end: state.cursor };
      paintSelection();
      break;
    case 'a':
    case 'A': {
      const range = state.selection ?? (state.cursor === null ? null : { start: state.cursor, end: state.cursor });
      if (!range) break;
      state.visual = null;
      state.selection = range;
      startComposer({ kind: 'new', ask: event.key === 'A' ? 'question' : 'comment', line: range.start, endLine: range.end });
      break;
    }
    case 'd':
      if (pending === 'd') deleteAtCursor();
      else { keys.pending = 'd'; keys.pendingAt = Date.now(); }
      break;
    case 'x': deleteAtCursor(); break;
    case 'e': editAtCursor(); break;
    case 'z':
      keys.pending = 'z';
      keys.pendingAt = Date.now();
      break;
    case 'Enter':
      if (state.cursorFold && cursorRow()) expandFold(cursorRow());
      break;
    case 'o':
      if (pending === 'z') {
        if (state.cursorFold && cursorRow()) expandFold(cursorRow());
        else foldThreads('o');
        break;
      }
      openInEditor();
      break;
    case 'c':
    case 'm':
      if (pending === 'z') foldThreads(event.key);
      break;
    case 'R':
      if (pending === 'z') foldThreads('R');
      else review.reread();
      break;
    case ' ':
      if (current) review.mark([current.path], !isReviewed(current));
      break;
    case 'v': markReviewedAndNext(); break;
    case 't': toggleFullDiff(); break;
    case 'T': toggleList(); break;
    case 'u': toggleOnlyUnviewed(); break;
    case 'S': submitReview(); break;
    case 'C':
      if (narrow()) togglePop();
      else document.body.classList.toggle('panel-hidden');
      break;
    case 'X': clearMarks(); break;
    case '/': openSearch(); break;
    case '?': $('#help').hidden = false; break;
    case 'Escape':
      if (state.selection) {
        state.visual = null;
        state.selection = null;
        paintSelection();
      } else if (!$('#search').hidden) {
        closeSearch();
      }
      break;
  }
});

// ---- Startup ----------------------------------------------------------------

// Until hello is answered there is no review to act on: what the person does
// waits for it, and a refused hello (the review could not be read) is asked
// again by the next thing they do. Nothing is drawn as an empty review.
for (const type of ['click', 'pointerdown', 'keydown', 'change', 'input', 'submit']) {
  window.addEventListener(type, event => {
    if (state.ready || event.target instanceof Node && $('#error').contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (type !== 'click' && type !== 'keydown') return;
    if (state.loading) toast('レビューを読み込んでいます。');
    else start();
  }, true);
}

async function start() {
  state.loading = api('hello');
  let hello;
  try {
    hello = await state.loading;
  } catch (error) {
    // Said in the banner, with what to do; no review is drawn in its place.
    throw new Refusal(`レビューを読み込めませんでした: ${error.message}\nページをクリックすると読み直します。`);
  } finally {
    state.loading = null;
  }
  $('#error').hidden = true;
  applyTheme(hello.theme);
  overall.value = overallSent = hello.snapshot.summary;
  state.ready = true;
  review.hello(hello);
  for (const message of early.splice(0)) told(message);
}

// What is being written is with the part before the page goes.
window.addEventListener('pagehide', () => review.drafts.flush());

renderKeys();
start();
