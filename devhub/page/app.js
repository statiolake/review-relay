'use strict';
// The standalone viewer's page (internal/viewer/assets/app.js), ported into
// DevHub's review: the same panes, drawing, cursor, keys and finder. What
// differs is underneath: the review is asked of the extension's `ui` part
// over DevHub's frame messages (`devhub.post` / `devhub.onMessage`,
// src/ui/frame.ts) instead of the viewer's HTTP API, and its comments are
// DevHub's — messages to the Agent beside the area, pending in a review or
// sent at once — not the core's threads.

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
  snapshot: null,     // src/ui/frame.ts Snapshot: the scope, the toggles, the comments, the Agent
  files: [],          // ReviewFile[] of the scope
  diff: null,         // FilesAnswer.diff
  filesError: null,   // the core's refusal of the scope, else null
  filesKey: '',
  comments: [],
  elements: [],       // ElementComment[]: comments on elements of DevHub's browser's pages
  elementComposer: null, // {kind: 'new', element} | {kind: 'edit', commentId} while writing one
  selected: null,     // path shown in #content
  view: null,         // ViewAnswer for `selected`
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
  pendingTarget: null,
  expanded: new Set(), // `${path}\0${itemKey}` of unfolded runs
  dirOpen: new Map(),
  threadFilter: 'pending',
  pendingRevision: false, // 指定 chosen with no revision written yet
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
    case 'snapshot': takeSnapshot(message.snapshot); break;
    case 'files': takeFiles(message); break;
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
const STATE_LABEL = { pending: '保留中', sent: '送信済み' };
const KIND_LABEL = { comment: 'コメント', question: '質問' };
/** The list's filter: a narrow page has none, and lists every comment. */
const threadFilter = () => narrow() ? 'all' : state.threadFilter;
const inFilter = root => threadFilter() === 'all' || root.state === threadFilter();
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

function takeSnapshot(snapshot) {
  const scopeChanged = state.snapshot && JSON.stringify(state.snapshot.scope) !== JSON.stringify(snapshot.scope);
  state.snapshot = snapshot;
  state.comments = snapshot.comments;
  state.elements = snapshot.elements;
  takePicked(snapshot.picked);
  if (document.activeElement !== $('#overall') && !overallComposing) {
    $('#overall').value = snapshot.summary;
    overallSent = snapshot.summary;
  }
  if (scopeChanged) {
    state.selected = null;
    state.view = null;
    state.composer = null;
  }
  renderTools();
  renderThreads();
  renderTree();
  renderHeader();
  renderView();
}

function takeFiles({ files, error }) {
  const key = JSON.stringify([files, error]);
  if (key === state.filesKey) return;
  state.filesKey = key;
  state.files = files?.files ?? [];
  state.diff = files?.diff ?? null;
  state.filesError = error;
  renderTools();
  renderTree();
  renderHeader();
  if (state.selected) refreshView();
  else if (state.files.length) openFile(orderedFiles()[0]?.path ?? state.files[0].path);
  else renderView();
}

/** Whether the file is drawn as the whole diff, not only what changed since it was viewed. */
const fullView = path => !(state.snapshot.sinceViewed && changedSinceReview(fileEntry(path)));

async function refreshView() {
  if (!state.selected) return;
  const path = state.selected;
  const view = await api('view', { path, full: fullView(path) });
  if (state.selected !== path) return; // another file was opened meanwhile
  if (state.view?.path === view.path && state.view.version === view.version) return;
  state.view = view;
  renderView();
  renderHeader();
}

async function openFile(path, target) {
  const switching = state.selected !== path;
  if (switching) {
    state.selected = path;
    state.view = null;
    state.selection = null;
    state.cursor = null;
    state.cursorFold = null;
    state.visual = null;
    state.composer = null;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) state.dirOpen.set(path.slice(0, i), true);
    renderTree();
    renderThreads();
    renderHeader();
    renderView();
  }
  state.pendingTarget = target ?? null;
  await refreshView();
  if (state.pendingTarget) scrollToPendingTarget();
  else if (switching) jumpToChange(1, true);
}

// ---- Scope, list and toggles (DevHub's) --------------------------------------

function renderTools() {
  const snapshot = state.snapshot;
  const scope = snapshot.scope;
  $('#scope').value = state.pendingRevision ? 'revision' : scope.kind;
  const base = state.diff?.base;
  $('#base').textContent = base ? `基準 ${base.name} (${base.commit.slice(0, 7)})` : '';
  $('#base').title = state.diff ? `git diff ${state.diff.args.join(' ')}` : '';
  const how = base ? baseHow(base) : null;
  $('#base-how').hidden = !how;
  $('#base-how').textContent = how?.text ?? '';
  $('#base-how').title = how?.title ?? '';
  const revising = scope.kind === 'revision' || state.pendingRevision;
  $('#revision').hidden = !revising;
  if (!revising) sayRevision(null);
  const input = $('#revision-input');
  if (document.activeElement !== input) input.value = scope.kind === 'revision' ? scope.revision : '';
  $('#recent').replaceChildren(...snapshot.recent.map(one => el('option', { value: one })));
  $('#forget').hidden = !(scope.kind === 'revision' && snapshot.recent.includes(scope.revision));
  for (const button of document.querySelectorAll('#list-toggle button')) {
    button.classList.toggle('active', button.dataset.list === snapshot.list);
  }
  $('#only-unviewed').classList.toggle('active', snapshot.onlyUnviewed);
  $('#mode').value = snapshot.mode;
  const pending = [...state.comments, ...state.elements].filter(c => c.state === 'pending').length;
  const submitLabel = pending ? `レビューを送信 (${pending})` : 'レビューを送信';
  $('#submit-review').textContent = submitLabel;
  $('#header-submit').textContent = submitLabel;
  renderAgent(snapshot);
}

/**
 * How the branch's base was chosen (the core's `base.by`), under its name:
 * a guess is seen as one, and its title says how to name another. None for
 * a base the person named.
 */
function baseHow(base) {
  const text = {
    pullRequest: `PR #${base.pullRequest} のベース`,
    nearest: base.tied ? `いちばん近い親ブランチ (ほか ${base.tied} 本も同じ近さ)` : 'いちばん近い親ブランチ',
    default: '既定のブランチ',
    name: null,
  }[base.by];
  if (text === undefined) throw new Error(`the core chose a base in a way this page does not know: ${base.by}`);
  if (text === null) return null;
  return {
    text: base.doubt ? `${text}。PR のベースは確かめられていません` : text,
    title: [...(base.doubt ? [base.doubt] : []), '違うときは「指定」を選んで、ブランチ名を書いてください。'].join('\n'),
  };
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
  const focused = document.activeElement?.classList.contains('agent-choice') && $('#agent').contains(document.activeElement);
  const line = [el('span', { class: 'label' }, '送り先')];
  if (agents.length >= 2) line.push(agentChoice(agents, snapshot.agent));
  if (snapshot.agent) line.push(agentPill(snapshot.agent, agents.length >= 2));
  else if (agents.length < 2) line.splice(0, 1, agentPill(null));
  $('#agent').replaceChildren(...line);
  // The keyboard stays on the choice drawn anew.
  if (focused) $('#agent .agent-choice')?.focus();
}

// The Workspace's Agents as DevHub has them now, asked as the pointer comes
// to the line, before the person opens the choice.
$('#agent').addEventListener('pointerenter', () => {
  if (state.ready) api('agents').catch(error => toast(error.message));
});

function agentChoice(agents, chosen) {
  const select = el('select', { class: 'agent-choice', title: '送り先の Agent を選ぶ' },
    ...(chosen ? [] : [el('option', { value: '', selected: true, disabled: true }, '選んでください')]),
    ...agents.map(agent => el('option', { value: agent.id, selected: agent.id === chosen?.id }, agent.name)));
  select.addEventListener('change', () => {
    api('chooseAgent', { id: select.value }).catch(error => toast(error.message));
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
      api('openAgent', { id: agent.id }).catch(error => toast(error.message));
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
    await api('scope', { kind });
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
  await api('scope', { kind, revision });
});
$('#revision-input').addEventListener('input', () => sayRevision(null));
$('#revision-input').addEventListener('keydown', async event => {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
  event.preventDefault();
  const input = event.target;
  if (event.key === 'Enter') {
    const revision = input.value;
    sayRevision(null);
    try {
      await api('revision', { revision });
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
$('#forget').addEventListener('click', () => api('forget', { revision: scopeOf().revision }));
for (const button of document.querySelectorAll('#list-toggle button')) {
  button.addEventListener('click', () => api('set', { name: 'list', value: button.dataset.list }));
}
const toggleList = () => api('set', { name: 'list', value: state.snapshot.list === 'tree' ? 'paths' : 'tree' });
const toggleOnlyUnviewed = () => api('set', { name: 'onlyUnviewed', value: !state.snapshot.onlyUnviewed });
$('#only-unviewed').addEventListener('click', toggleOnlyUnviewed);
$('#reread').addEventListener('click', () => api('reread'));
$('#mode').addEventListener('change', event => api('set', { name: 'mode', value: event.target.value }));

async function clearMarks() {
  if (await dialog('この差分の確認済みの印をすべて消しますか。', [{ label: '消去', value: true, class: 'destructive' }])) {
    await api('clearMarks');
  }
}

// ---- File tree --------------------------------------------------------------

function buildTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push({ name: parts.at(-1), file });
  }
  return root;
}

/** The files the list shows: every one, or only those still to view. */
function listedFiles() {
  return state.snapshot.onlyUnviewed ? state.files.filter(file => !isReviewed(file)) : state.files;
}

// The list's files in display order; also drives next/previous file.
function orderedFiles() {
  if (state.snapshot.list === 'paths') return [...listedFiles()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out = [];
  const walk = node => {
    for (const dir of [...node.dirs.keys()].sort()) walk(node.dirs.get(dir));
    for (const entry of node.files) out.push(entry.file);
  };
  walk(buildTree(listedFiles()));
  return out;
}

// Every tree row is [indent][twisty][checkbox][name][extras], so names line
// up by depth alone; the indent span alone draws the guides.
function indent(depth) {
  return el('span', { class: 'indent', style: `width:${depth * 16}px` });
}

// A reviewed checkbox for a file, or for a directory covering all its files:
// checked when all are reviewed, indeterminate when some are.
function reviewBox(files) {
  const done = files.filter(isReviewed).length;
  const box = el('input', {
    type: 'checkbox', checked: done === files.length, tabindex: '-1',
    title: files.length === 1 ? '確認済み' : `${done} / ${files.length} 確認済み`,
    onclick: event => event.stopPropagation(),
    onchange: event => setReviewedMany(files, event.target.checked),
  });
  box.indeterminate = done > 0 && done < files.length;
  return box;
}

function allFiles(node) {
  return [...node.files.map(entry => entry.file), ...[...node.dirs.values()].flatMap(allFiles)];
}

// A row of the tree: focusable, Enter does what a click does, Space ticks
// its reviewed box.
function treeRow(attrs, box, ...children) {
  return el('div', {
    ...attrs, role: 'treeitem', tabindex: '0',
    onkeydown: event => {
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); attrs.onclick(); }
      if (event.key === ' ') { event.preventDefault(); event.stopPropagation(); box.click(); }
    },
  }, ...children);
}

function fileRow(file, name, depth, threadsByPath) {
  const threads = threadsByPath.get(file.path) ?? [];
  const pending = threads.filter(s => s === 'pending').length;
  const box = reviewBox([file]);
  return treeRow({
    class: `node file${file.path === state.selected ? ' selected' : ''}${isReviewed(file) ? ' reviewed' : ''}`,
    'data-path': file.path,
    title: file.oldPath ? `${file.oldPath} → ${file.path}` : file.path,
    onclick: () => openFile(file.path),
  }, box,
  indent(depth),
  el('span', { class: 'twisty file-icon' }, icon('file', 14)),
  box,
  el('span', { class: 'name' }, name),
  threads.length > 0 && el('span', {
    class: `pip ${pending ? 'pending' : 'sent'}`,
    title: `コメント ${threads.length} 件、保留中 ${pending} 件`,
  }, String(threads.length)),
  changedSinceReview(file)
    ? el('span', { class: 'status since-review', title: '確認後に変更あり' }, `${file.status}•`)
    : el('span', { class: `status status-${file.status}`, title: file.untracked ? '未追跡' : STATUS_NAMES[file.status] }, file.status));
}

function renderTree() {
  const container = $('#tree');
  const scrollTop = container.scrollTop;
  const focused = document.activeElement?.closest('#tree [data-path]')?.dataset.path;
  const threadsByPath = new Map();
  for (const c of roots()) {
    const list = threadsByPath.get(c.path) ?? [];
    list.push(c.state);
    threadsByPath.set(c.path, list);
  }
  const rows = [];

  if (state.snapshot.list === 'paths') {
    for (const file of orderedFiles()) rows.push(fileRow(file, file.path, 0, threadsByPath));
  } else {
    const walk = (node, prefix, depth) => {
      for (const name of [...node.dirs.keys()].sort()) {
        // Compact chains of single-child directories.
        let child = node.dirs.get(name);
        let label = name;
        while (child.files.length === 0 && child.dirs.size === 1) {
          const [only] = child.dirs.keys();
          label += '/' + only;
          child = child.dirs.get(only);
        }
        const path = prefix + label;
        const open = state.dirOpen.get(path) ?? true;
        const box = reviewBox(allFiles(child));
        rows.push(treeRow({
          class: 'node dir', 'aria-expanded': String(open), 'data-path': `${path}/`,
          onclick: () => { state.dirOpen.set(path, !open); renderTree(); },
        }, box,
        indent(depth),
        el('span', { class: `twisty${open ? ' open' : ''}` }, icon('chevron')),
        box,
        el('span', { class: 'name' }, label)));
        if (open) walk(child, path + '/', depth + 1);
      }
      for (const { name, file } of node.files) rows.push(fileRow(file, name, depth, threadsByPath));
    };
    walk(buildTree(listedFiles()), '', 0);
  }
  if (rows.length === 0) {
    rows.push(state.filesError !== null
      ? el('div', { class: 'empty error' }, state.filesError)
      : state.filesKey === '' || (state.files.length === 0 && state.diff === null)
        ? el('div', { class: 'empty' }, '差分を読んでいます…')
        : state.files.length === 0
          ? el('div', { class: 'empty' }, el('strong', {}, '変更はありません'), 'この差分は空です。')
          : el('div', { class: 'empty' }, el('strong', {}, 'すべて確認済み'), '未確認のファイルはありません。'));
  }
  container.replaceChildren(...rows);
  container.scrollTop = scrollTop;
  if (focused) container.querySelector(`[data-path="${CSS.escape(focused)}"]`)?.focus();

  const done = state.files.filter(isReviewed).length;
  const total = state.files.length;
  $('#progress-fill').style.width = total ? `${(done / total) * 100}%` : '0';
  $('#progress-text').textContent = done === total && total > 0 ? 'すべて確認済み' : `${done} / ${total} 確認済み`;
}

async function setReviewed(file, checked) {
  await setReviewedMany([file], checked);
}

async function setReviewedMany(files, checked) {
  await api('mark', { files: files.map(file => ({ path: file.path, hash: checked ? file.hash : '' })) });
  // Drawn now; the scope's files told next agree.
  for (const file of files) file.viewed = checked ? 'viewed' : undefined;
  renderTree();
  renderHeader();
  await refreshView();
}

// Marks the open file reviewed and opens the next file still to review.
async function markReviewedAndNext() {
  const current = fileEntry(state.selected);
  if (!current) return;
  const files = orderedFiles();
  const index = files.indexOf(current);
  const next = [...files.slice(index + 1), ...files.slice(0, Math.max(index, 0))].find(f => f !== current && !isReviewed(f));
  await setReviewed(current, true);
  if (next) await openFile(next.path);
  else toast('確認するファイルはもうありません。');
}

// Switches a changed-since-review file between those changes and the whole diff.
async function toggleFullDiff() {
  const file = fileEntry(state.selected);
  if (!changedSinceReview(file)) { toast('確認後の変更はありません。'); return; }
  await api('set', { name: 'sinceViewed', value: !state.snapshot.sinceViewed });
  state.snapshot = { ...state.snapshot, sinceViewed: !state.snapshot.sinceViewed };
  await refreshView();
  renderHeader();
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
  $('#layout-toggle').hidden = !view?.changed;
  for (const toggle of document.querySelectorAll('#layout-toggle button')) {
    toggle.classList.toggle('active', toggle.dataset.layout === state.snapshot.layout);
  }
  const slash = path.lastIndexOf('/');
  $('#crumb-dir').textContent = path.slice(0, slash + 1);
  $('#crumb-name').textContent = path.slice(slash + 1);
  $('#crumb').title = path;

  const file = fileEntry(path);
  let status = view?.status ? STATUS_NAMES[view.status] ?? view.status : view && !view.changed ? '変更なし' : '';
  if (file?.untracked) status = '未追跡';
  if (view?.oldPath) status += ` (${view.oldPath} から)`;
  if (view?.sinceReview) status = '確認した時点からの差分';
  $('#file-status').textContent = status;

  const stat = $('#file-stat');
  stat.replaceChildren();
  if (view?.changed) {
    const adds = view.lines.filter(l => l.k === '+').length;
    const dels = view.lines.filter(l => l.k === '-').length;
    stat.append(el('span', { class: 'a' }, `+${adds}`), el('span', { class: 'd' }, `−${dels}`));
  }
  const sinceToggle = $('#since-toggle');
  sinceToggle.hidden = !changedSinceReview(file);
  sinceToggle.classList.toggle('active', !!view?.sinceReview);
  $('#change-nav').hidden = !view?.lines.some(l => l.k !== ' ');
  $('#editor-button').hidden = !path;
}

$('#since-toggle').addEventListener('click', toggleFullDiff);
$('#prev-change').addEventListener('click', () => jumpToChange(-1));
$('#next-change').addEventListener('click', () => jumpToChange(1));
$('#editor-button').addEventListener('click', () => openInEditor());

for (const button of document.querySelectorAll('#layout-toggle button')) {
  button.addEventListener('click', async () => {
    state.snapshot = { ...state.snapshot, layout: button.dataset.layout };
    renderHeader();
    renderView();
    await api('set', { name: 'layout', value: button.dataset.layout });
  });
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

function renderThreads() {
  const all = sortedComments();
  const counts = { all: all.length + state.elements.length, pending: 0, sent: 0 };
  for (const root of [...all, ...state.elements]) counts[root.state]++;
  const count = $('#comments-count');
  count.textContent = counts.all ? String(counts.all) : '';
  count.classList.toggle('pending', counts.pending > 0);
  $('#comments-button').setAttribute('aria-label', `コメント一覧 (${counts.all} 件、保留中 ${counts.pending} 件)`);
  if (!$('#comments-pop').hidden) renderPop();
  for (const button of document.querySelectorAll('#thread-filter button')) {
    button.classList.toggle('active', button.dataset.filter === state.threadFilter);
    button.querySelector('span').textContent = counts[button.dataset.filter] || '';
  }
  const shown = all.filter(inFilter);

  const rows = elementRows(state.elements.filter(inFilter), false);
  let currentPath = null;
  for (const root of shown) {
    if (root.path !== currentPath) {
      currentPath = root.path;
      rows.push(el('div', { class: 'group-head', title: root.path }, root.path));
    }
    const go = () => openFile(root.path, targetOf(root));
    rows.push(el('div', {
      class: `thread-item ${root.state}${root.path === state.selected ? ' current' : ''}`,
      title: `${STATE_LABEL[root.state]}\n\n${root.body}`,
      tabindex: '0', role: 'button',
      onclick: go,
      onkeydown: event => { if (event.key === 'Enter' && event.target === event.currentTarget) { event.preventDefault(); event.stopPropagation(); go(); } },
    },
    el('div', { class: 'title' },
      el('span', { class: 'dot' }, '●'),
      el('span', { class: 'lines' }, lineLabel(root)),
      el('span', { class: 'preview' }, root.body.split('\n')[0])),
    el('div', { class: 'sub' },
      `${KIND_LABEL[root.kind]} · ${STATE_LABEL[root.state]}${root.sentAt === undefined ? '' : ` ${formatTime(root.sentAt)}`}`),
    el('div', { class: 'hover-actions' },
      root.state === 'pending' && el('button', {
        class: 'square', title: '編集',
        onclick: event => { event.stopPropagation(); openFile(root.path, targetOf(root)).then(() => startComposer({ kind: 'edit', commentId: root.id })); },
      }, icon('edit')),
      el('button', { class: 'square danger-text', title: '削除', onclick: event => { event.stopPropagation(); removeComment(root.id); } }, icon('trash')))));
  }
  if (rows.length === 0) {
    rows.push(counts.all
      ? el('div', { class: 'empty' }, 'この絞り込みにコメントはありません。')
      : el('div', { class: 'empty' }, el('strong', {}, 'コメントはまだありません'), EMPTY_HINT));
  }
  const focus = composerFocus(elementText);
  // The element's composer is in the popover while the page is narrow.
  $('#threads').replaceChildren(...(narrow() ? rows : withElementComposer(rows)));
  restoreFocus(elementText, focus);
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

/** The rows of comments on elements, under their own head; `inPop` for the popover's. */
function elementRows(comments, inPop) {
  if (comments.length === 0) return [];
  const rows = [el('div', { class: 'group-head', title: 'DevHub のブラウザの要素' }, 'ブラウザの要素')];
  for (const root of comments) {
    const edit = () => startElementComposer({ kind: 'edit', commentId: root.id });
    rows.push(el('div', {
      class: `thread-item element-item${inPop ? ' pop-item' : ''} ${root.state}`,
      'data-element': root.id,
      title: `${STATE_LABEL[root.state]}\n${root.element.url}\n${root.element.selector}\n\n${root.body}`,
      tabindex: '0', role: 'button',
      onclick: () => { if (root.state === 'pending') edit(); },
      onkeydown: event => { if (event.key === 'Enter' && event.target === event.currentTarget && root.state === 'pending') { event.preventDefault(); event.stopPropagation(); edit(); } },
    },
    el('div', { class: 'title' },
      el('span', { class: 'dot' }, '●'),
      el('span', { class: 'lines element-tag' }, `<${root.element.tag}>`),
      el('span', { class: 'preview' }, root.body.split('\n')[0])),
    el('div', { class: 'sub' },
      `要素 · ${STATE_LABEL[root.state]}${root.sentAt === undefined ? '' : ` ${formatTime(root.sentAt)}`} · ${root.element.text || root.element.selector}`),
    el('div', { class: 'hover-actions' },
      root.state === 'pending' && el('button', {
        class: 'square', title: '編集', 'data-action': 'edit',
        onclick: event => { event.stopPropagation(); edit(); },
      }, icon('edit')),
      el('button', { class: 'square danger-text', title: '削除', 'data-action': 'delete', onclick: event => { event.stopPropagation(); removeComment(root.id); } }, icon('trash')))));
  }
  return rows;
}

const elementText = el('textarea', { spellcheck: 'false', placeholder: 'この要素についてエージェントに見てほしいこと' });
const elementComposerEl = el('div', { class: 'composer element-composer' },
  el('div', { class: 'title' }),
  el('div', { class: 'element-where' }),
  elementText,
  el('div', { class: 'actions' },
    el('span', { class: 'hint' }, ...keycaps(commandNotation('CR')), ' で送信 · ', ...keycaps('<Esc>'), ' でやめる'),
    el('button', { class: 'ghost', onclick: () => closeElementComposer() }, 'やめる'),
    el('button', { class: 'primary', onclick: () => submitElementComposer() })));
elementText.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && commandKey(event)) { event.preventDefault(); submitElementComposer(); }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeElementComposer(); }
});

/** The rows, the element's composer first while one is written. */
function withElementComposer(rows) {
  return state.elementComposer ? [elementComposerEl, ...rows] : rows;
}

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
  const element = await api('pickElement');
  if (element === null) toast('要素は選ばれませんでした。');
}

/** The snapshot's element picked and not written about yet: its composer open, or closed when there is none. */
function takePicked(picked) {
  const composer = state.elementComposer;
  if (picked === null) {
    if (composer?.kind === 'new') {
      state.elementComposer = null;
      elementText.value = '';
    }
    return;
  }
  if (composer?.kind === 'new' && JSON.stringify(composer.element) === JSON.stringify(picked)) return;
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
  elementText.value = composer.kind === 'new' ? '' : elementOf(composer.commentId).body;
  if (narrow() && $('#comments-pop').hidden) openPop();
  document.body.classList.remove('panel-hidden');
  renderThreads();
  elementText.focus();
}

/** Stops writing; the element of a new comment is dropped (the part keeps it until then). */
function closeElementComposer() {
  dropPicked();
  renderThreads();
}

function dropPicked() {
  if (state.elementComposer?.kind === 'new') void api('dropPicked');
  state.elementComposer = null;
  elementText.value = '';
}

async function submitElementComposer() {
  const composer = state.elementComposer;
  const body = elementText.value;
  if (!composer || !body.trim()) return;
  if (composer.kind === 'new') {
    const sentTo = await api('elementComment', { element: composer.element, body });
    if (sentTo !== null) toast(`${sentTo} に送りました。`);
  } else {
    await api('edit', { id: composer.commentId, body });
  }
  // Only discard the text once the part has it (and has let go of the element).
  state.elementComposer = null;
  elementText.value = '';
  renderThreads();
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

function renderView() {
  const content = $('#content');
  const view = state.view;
  const fileComments = view ? state.comments.filter(c => c.path === view.path) : [];
  const key = JSON.stringify([state.selected, view?.version, view?.path, state.snapshot.layout, fileComments, state.composer,
    [...state.expanded], state.pendingTarget, search.query, [...state.hiddenThreads], [...state.openSent], state.picker]);
  if (key === state.renderedKey) {
    applySelection();
    return;
  }
  search.stale = true;
  state.renderedKey = key;

  if (!view) {
    content.replaceChildren(state.selected
      ? el('div', { class: 'empty big' }, '読んでいます…')
      : state.filesError !== null
        ? el('div', { class: 'empty big error' }, state.filesError)
        : state.diff === null
          ? el('div', { class: 'empty big' }, '差分を読んでいます…')
          : state.files.length === 0
            ? el('div', { class: 'empty big' }, el('strong', {}, '変更はありません'))
        : el('div', { class: 'empty big' },
          el('strong', {}, 'ファイルが開いていません'),
          ...keycaps('}'), ' 次のファイル · ', ...keycaps(commandNotation('e')), ' ファイルへ移動 · ', ...keycaps('?'), ' キー'));
    return;
  }
  if (view.binary) {
    content.replaceChildren(el('div', { class: 'empty big' }, el('strong', {}, 'バイナリファイルです')));
    return;
  }

  const anchor = captureAnchor();
  const composerFocus = captureComposerFocus();
  let maxLine = 0;
  let maxNumber = 0;
  const oldNumbers = new Set();
  for (const line of view.lines) {
    maxLine = Math.max(maxLine, line.n ?? 0);
    maxNumber = Math.max(maxNumber, line.n ?? 0, line.o ?? 0);
    if (line.o !== undefined && line.n === undefined) oldNumbers.add(line.o);
  }
  // A file with no change in the diff is drawn as it is.
  const mode = !view.changed ? 'plain' : state.snapshot.layout;
  const body = el('div', { class: `code ${mode}`, style: `--num-w:${Math.max(3, String(maxNumber).length) + 3}ch` });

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
        if (oldMarks.get(n) !== 'pending') oldMarks.set(n, status);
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
  const afterNew = line => {
    const nodes = (byEnd.get(line) ?? []).map(renderThread);
    if (state.composer?.kind === 'new' && state.composer.endLine === line) nodes.push(composerEl);
    return nodes;
  };

  if (view.notice) body.append(el('div', { class: 'notice' }, view.notice));
  const syntax = highlightView(view);
  const since = new Set(view.sinceLines ?? []);
  const code = (cls, line, side) => {
    const cell = el('div', { class: cls });
    if (!line) return cell;
    const html = side === 'old' ? syntax?.old.get(line.o) : syntax?.new.get(line.n);
    if (html === undefined) cell.textContent = line.t;
    else cell.innerHTML = html;
    return cell;
  };
  const number = line => el('div', { class: `num new ${KIND_CLASS[line.k]}${since.has(line.n) ? ' since' : ''}`, 'data-line': line.n - 1, title: 'この行にコメント (ドラッグで範囲)' }, String(line.n));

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
      const fold = el('div', {
        class: 'fold', 'data-key': `f${itemKey(items[i])}`,
        onclick: () => expandFold(fold),
      }, `変更のない ${count} 行を表示`);
      fold.runKey = runKey;
      body.append(fold);
      i = end;
      previousChanged = false;
      continue;
    }
    const item = items[i];
    const row = mode === 'split' ? splitRow(item.left, item.right, code, number)
      : mode === 'plain' ? plainRow(item.line, code, number) : inlineRow(item.line, code, number);
    if (item.changed && !previousChanged) row.classList.add('change-start');
    previousChanged = item.changed;
    const mark = item.n ? marks.get(item.n - 1) : undefined;
    if (mark) row.dataset.mark = mark.status;
    const deletedOnly = item.n === undefined && item.o !== undefined;
    if (deletedOnly && oldMarks.has(item.o)) row.dataset.mark = oldMarks.get(item.o);
    body.append(row);
    if (item.n) body.append(...afterNew(item.n - 1));
    if (deletedOnly) body.append(...(byOldEnd.get(item.o) ?? []).map(renderThread));
    i++;
  }
  if (outside.length) {
    body.append(el('div', { class: 'outside-head' }, 'いまの内容の外にあるコメント'), ...outside.filter(shown).map(renderThread));
  }
  content.replaceChildren(body);
  applySelection();
  restoreAnchor(anchor);
  restoreComposerFocus(composerFocus);
  updateSearch();
}

const MARK_RANK = { sent: 0, pending: 1 };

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
const highlightCache = { version: null, value: null };

function highlightView(view) {
  if (highlightCache.version !== view.version) {
    highlightCache.version = view.version;
    highlightCache.value = computeHighlight(view);
  }
  return highlightCache.value;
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
    return el('div', { class: 'thread sent collapsed', 'data-root': root.id },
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
  return el('div', { class: `thread ${root.state}`, 'data-root': root.id },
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
        el('span', { class: 'actions' },
          root.side === 'new' && el('button', { class: 'ghost square', title: '返信: 同じ行にコメント', 'data-action': 'reply', onclick: event => { event.stopPropagation(); replyInView(root); } }, icon('reply')),
          root.state === 'pending' && el('button', { class: 'ghost square', title: '編集 (e)', onclick: event => { event.stopPropagation(); startComposer({ kind: 'edit', commentId: root.id }); } }, icon('edit')),
          el('button', { class: 'ghost square danger-text', title: '削除 (x)', onclick: event => { event.stopPropagation(); confirmRemove(root); } }, icon('trash')))),
      composing
        ? composerEl
        : el('div', { class: 'body' }, root.body))));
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

const cursorRows = () => [...document.querySelectorAll('#content .row[data-line], #content .fold')];
const rowOfLine = line => $(`#content .row[data-line="${line}"]`);
const isCursorRow = row => row.classList.contains('fold')
  ? row.dataset.key === state.cursorFold
  : Number(row.dataset.line) === state.cursor;
const cursorRow = () => cursorRows().find(isCursorRow) ?? null;

function setCursorRow(row, reveal = true) {
  if (!row.classList.contains('fold')) { setCursor(Number(row.dataset.line), reveal); return; }
  state.cursor = null;
  state.cursorFold = row.dataset.key;
  applySelection();
  if (reveal) revealCursor();
}

// Shows the folded run and keeps the cursor where the fold was, on the first
// revealed line.
function expandFold(fold) {
  const position = cursorRows().indexOf(fold);
  const hadCursor = isCursorRow(fold);
  state.expanded.add(fold.runKey);
  renderView();
  if (hadCursor) setCursorRow(cursorRows()[position]);
}

function setCursor(line, reveal = true) {
  state.cursor = line;
  state.cursorFold = null;
  if (state.visual !== null) {
    state.selection = { start: Math.min(state.visual, line), end: Math.max(state.visual, line) };
  }
  applySelection();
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
  let i = rows.findIndex(isCursorRow);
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
  const all = [...content.querySelectorAll('.row')];
  const starts = all.filter(row => row.classList.contains('change-start'));
  let target;
  if (fromTop) {
    target = starts[0];
    if (!target) { content.scrollTop = 0; moveCursorTo(0); return; }
  } else {
    const here = all.indexOf(rowOfLine(state.cursor));
    const top = content.getBoundingClientRect().top + 96;
    // Without a cursor, measure from the scroll position.
    const after = here >= 0
      ? row => all.indexOf(row) > here
      : row => row.getBoundingClientRect().top > top + 4;
    const candidates = count > 0 ? starts.filter(after) : starts.filter(row => !after(row) && row !== rowOfLine(state.cursor)).reverse();
    target = candidates[Math.min(Math.abs(count), candidates.length) - 1];
    if (!target) { toast(count > 0 ? 'この先に変更はありません。' : 'この前に変更はありません。'); return; }
  }
  scrollRowIntoView(target);
  // A block may start with deleted lines; the cursor goes to its first new-side line.
  const landing = all.slice(all.indexOf(target)).find(row => row.dataset.line !== undefined);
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

function applySelection() {
  const selection = state.selection;
  for (const row of document.querySelectorAll('#content .row[data-line]')) {
    const line = Number(row.dataset.line);
    row.classList.toggle('selected', !!selection && line >= selection.start && line <= selection.end);
    row.classList.toggle('cursor', line === state.cursor);
  }
  for (const fold of document.querySelectorAll('#content .fold')) fold.classList.toggle('cursor', isCursorRow(fold));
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
  applySelection();
});

$('#content').addEventListener('mouseover', event => {
  if (!state.drag) return;
  const row = event.target.closest('.row[data-line]');
  if (!row) return;
  const line = Number(row.dataset.line);
  state.selection = { start: Math.min(state.drag.anchor, line), end: Math.max(state.drag.anchor, line) };
  applySelection();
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
    el('span', { class: 'hint' }, ...keycaps(commandNotation('CR')), ' で送信 · ', ...keycaps('<Esc>'), ' でやめる'),
    el('button', { class: 'ghost', onclick: () => closeComposer() }, 'やめる'),
    el('button', { class: 'primary', onclick: () => submitComposer() }, 'コメント')));
const composerText = composerEl.querySelector('textarea');

composerText.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && commandKey(event)) { event.preventDefault(); submitComposer(); }
  if (event.key === 'Escape') { event.preventDefault(); closeComposer(); }
});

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
    composerText.value = '';
  } else {
    submit.textContent = '保存';
    composerText.placeholder = '';
    composerText.value = commentOf(composer.commentId).body;
  }
  renderView();
  composerText.focus();
}

function closeComposer() {
  if (state.composer?.kind === 'new') state.selection = null;
  state.visual = null;
  state.composer = null;
  composerText.blur();
  renderView();
}

async function submitComposer() {
  const composer = state.composer;
  const body = composerText.value;
  if (!body.trim()) return;
  if (composer.kind === 'new') {
    const sentTo = await api('comment', {
      path: state.view.path, start: composer.line + 1, end: composer.endLine + 1, body,
      kind: composer.ask, full: fullView(state.view.path),
    });
    if (sentTo !== null) toast(`${sentTo} に送りました。`);
  } else {
    await api('edit', { id: composer.commentId, body });
  }
  // Only discard the text once the part has it.
  composerText.value = '';
  composerText.blur();
  state.composer = null;
  state.selection = null;
  state.visual = null;
  renderView();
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
  await api('delete', { id });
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
  await sendOverall();
  const agent = await api('submit');
  overall.value = overallSent = '';
  toast(`${agent} にレビューを送りました。`);
}

$('#submit-review').addEventListener('click', submitReview);
$('#clear-review').addEventListener('click', async () => {
  const choice = await dialog('どれを消しますか。消したコメントは戻せません。', [
    { label: '確認済みの印', value: 'marks' },
    { label: 'コメントをすべて', value: 'comments', class: 'destructive' },
  ]);
  if (choice === 'marks') await api('clearMarks');
  if (choice === 'comments') await api('deleteComments');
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
    el('button', { class: 'ghost', onclick: () => closePopReply() }, 'やめる'),
    el('button', { class: 'primary', onclick: () => submitPopReply() })));
popText.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && commandKey(event)) { event.preventDefault(); submitPopReply(); }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePopReply(); }
});

function renderPop() {
  const rows = elementRows(state.elements, true);
  let currentPath = null;
  for (const root of sortedComments()) {
    if (root.path !== currentPath) {
      currentPath = root.path;
      rows.push(el('div', { class: 'group-head', title: root.path }, root.path));
    }
    const go = () => goToComment(root);
    rows.push(el('div', {
      class: `thread-item pop-item ${root.state}${root.path === state.selected ? ' current' : ''}`,
      'data-comment': root.id, title: `${STATE_LABEL[root.state]}\n\n${root.body}`,
      tabindex: '0', role: 'button',
      onclick: go,
      onkeydown: event => { if (event.key === 'Enter' && event.target === event.currentTarget) { event.preventDefault(); event.stopPropagation(); go(); } },
    },
    el('div', { class: 'title' },
      el('span', { class: 'dot' }, '●'),
      el('span', { class: 'lines' }, lineLabel(root)),
      el('span', { class: 'preview' }, root.body.split('\n')[0])),
    el('div', { class: 'sub' },
      `${KIND_LABEL[root.kind]} · ${STATE_LABEL[root.state]}${root.sentAt === undefined ? '' : ` ${formatTime(root.sentAt)}`}`),
    el('div', { class: 'hover-actions' },
      root.side === 'new' && el('button', {
        class: 'square', title: '返信: 同じ行にコメント', 'data-action': 'reply',
        onclick: event => { event.stopPropagation(); startPopReply(root); },
      }, icon('reply')),
      root.state === 'pending' && el('button', {
        class: 'square', title: '編集', 'data-action': 'edit',
        onclick: event => { event.stopPropagation(); closePop(); openFile(root.path, targetOf(root)).then(() => startComposer({ kind: 'edit', commentId: root.id })); },
      }, icon('edit')),
      el('button', { class: 'square danger-text', title: '削除', 'data-action': 'delete', onclick: event => { event.stopPropagation(); removeComment(root.id); } }, icon('trash')))));
    if (pop.reply === root.id) rows.push(popComposer);
  }
  if (pop.reply !== null && !commentOf(pop.reply)) pop.reply = null;
  if (rows.length === 0) {
    rows.push(el('div', { class: 'empty' }, el('strong', {}, 'コメントはまだありません'), EMPTY_HINT));
  }
  const focus = composerFocus(popText);
  const elementFocus = composerFocus(elementText);
  $('#pop-list').replaceChildren(...withElementComposer(rows));
  restoreFocus(popText, focus);
  restoreFocus(elementText, elementFocus);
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
  renderPop();
  placePop();
  ($('#pop-list .pop-item') ?? $('#comments-pop')).focus();
}

function closePop() {
  if ($('#comments-pop').hidden) return;
  pop.reply = null;
  popText.value = '';
  dropPicked();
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
  if (pop.reply !== root.id) popText.value = '';
  pop.reply = root.id;
  popComposer.querySelector('.title').textContent = `${lineLabel(root)} への返信`;
  popComposer.querySelector('.primary').textContent = state.snapshot.mode === 'review' ? 'レビューに追加' : '単発で送る';
  renderPop();
  popText.focus();
}

function closePopReply() {
  pop.reply = null;
  popText.value = '';
  renderPop();
  $('#pop-list .pop-item')?.focus();
}

async function submitPopReply() {
  const root = commentOf(pop.reply);
  const body = popText.value;
  if (!root || !body.trim()) return;
  const sentTo = await api('comment', {
    path: root.path, start: root.start, end: root.end, body, kind: 'comment', full: fullView(root.path),
  });
  if (sentTo !== null) toast(`${sentTo} に送りました。`);
  // Only discard the text once the part has it.
  pop.reply = null;
  popText.value = '';
  renderPop();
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

  const files = orderedFiles();
  const index = files.findIndex(f => f.path === state.selected);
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
      const next = files[event.key === '}' ? index + count : (index < 0 ? files.length : index) - count];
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
      applySelection();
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
      else api('reread');
      break;
    case ' ':
      if (current) setReviewed(current, !isReviewed(current));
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
        applySelection();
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
  state.snapshot = hello.snapshot;
  state.comments = hello.snapshot.comments;
  state.elements = hello.snapshot.elements;
  $('#overall').value = overallSent = hello.snapshot.summary;
  state.ready = true;
  renderTools();
  renderThreads();
  takePicked(hello.snapshot.picked);
  takeFiles(hello);
  renderView();
  for (const message of early.splice(0)) told(message);
}

renderKeys();
start();
