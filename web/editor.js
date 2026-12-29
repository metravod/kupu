import { manuscriptLayout } from './manuscript.mjs';
import { liveMarkdown } from './live-markdown.mjs';
import { reviewGroups, changes, singleChange, rebase, revert, baseline, merge } from './review.mjs';
import { docHash, parseLocationHash } from './board.mjs';
import { createBoardController } from './canvas.js';
import { createBoardChatController } from './board-chat.js';
const $ = s => document.querySelector(s);
const el = { files: $('#files'), text: $('#text'), preview: $('#preview'), docname: $('#docname'),
  dirty: $('#dirty'), log: $('#log'), q: $('#q'), send: $('#send'), status: $('#status'),
  chip: $('#chip'), harness: $('#harness'), model: $('#model'), save: $('#save'), conflict: $('#conflict'),
  diff: $('#diff'), toast: $('#toast') };

const cm = CodeMirror(el.text, {
  lineWrapping:true, tabSize:4, readOnly:'nocursor', singleCursorHeightPerLine:false,
  screenReaderLabel:'Текст документа'
});
let syncingText = false;
const markdownView = liveMarkdown(cm);
function selection() {
  return { start:cm.indexFromPos(cm.getCursor('from')), end:cm.indexFromPos(cm.getCursor('to')),
    backward:cm.indexFromPos(cm.getCursor('anchor')) > cm.indexFromPos(cm.getCursor('head')) };
}
function selectRange(start, end, backward = false) {
  const from = cm.posFromIndex(start), to = cm.posFromIndex(end);
  cm.setSelection(backward ? to : from, backward ? from : to, {scroll:false});
}

// The whole client state. `rev` is the revision we last synced with the disk;
// sending it as `expect` on save is what turns a silent overwrite into a 409.
const st = { doc: null, rev: null, disk: '', draft: '', dirty: false, chat: null,
  pending: [], conflict: null, saving: false, polling: false, discussion: null };
let generation = 0;
const api = {
  async get(url) { const r = await fetch(url); if (!r.ok) throw await errOf(r); return r.json(); },
  async post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw await errOf(r); return r.json();
  },
  async del(url) { const r = await fetch(url, { method: 'DELETE' }); if (!r.ok) throw await errOf(r); return r.json(); },
};
async function errOf(r) {
  let msg = r.statusText;
  try { msg = (await r.json()).error || msg; } catch {}
  const e = new Error(msg); e.status = r.status; return e;
}
let toastTimer;
function toast(msg, opts = false) {
  const isErr = typeof opts === 'boolean' ? opts : !!opts?.isErr;
  const actionLabel = typeof opts === 'object' ? opts?.actionLabel : null;
  const onAction = typeof opts === 'object' ? opts?.onAction : null;
  const duration = typeof opts === 'object' && opts?.duration ? opts.duration : (isErr ? 5200 : 2200);

  const textSpan = document.createElement('span');
  textSpan.textContent = msg;
  if (actionLabel && typeof onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.onclick = () => {
      clearTimeout(toastTimer);
      el.toast.className = '';
      onAction();
    };
    el.toast.replaceChildren(textSpan, btn);
    el.toast.className = 'on has-action' + (isErr ? ' err' : '');
  } else {
    el.toast.replaceChildren(textSpan);
    el.toast.className = 'on' + (isErr ? ' err' : '');
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.className = ''; }, duration);
}

let currentHash = location.hash || '';
function syncHash(nextHash, mode = 'push') {
  currentHash = nextHash;
  if (mode === 'none') return;
  if (mode === 'replace') {
    if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
  } else if (location.hash !== nextHash) {
    history.pushState(null, '', nextHash);
  }
}
function revertHash() {
  const target = currentHash || (location.pathname + location.search);
  if ((location.hash || '') !== currentHash) {
    history.replaceState(null, '', target);
  }
}

// ---------------------------------------------------------------- files ----
let board;
let boardChat;

function syncLibrarySelection() {
  const activeBoard = board?.getMode() !== 'doc' ? board?.getActiveBoardPath() : null;
  $('#boards-list')?.querySelectorAll('[data-board-path]').forEach(b => {
    b.classList.toggle('on', !!activeBoard && b.dataset.boardPath === activeBoard);
  });
  el.files.querySelectorAll('[data-path]').forEach(b => {
    b.classList.toggle('on', !activeBoard && b.dataset.path === st.doc);
  });
  const splitBtn = $('#split-to-board');
  if (splitBtn) splitBtn.hidden = !(board?.getMode() === 'doc' && st.doc);
}

async function loadFiles() {
  const [{ docs }, { boards }] = await Promise.all([
    api.get('/api/docs'),
    api.get('/api/boards').catch(() => ({ boards: [] })),
  ]);

  const boardsList = $('#boards-list');
  if (boardsList) {
    const bFrag = document.createDocumentFragment();
    for (const b of boards || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.boardPath = b.path;
      btn.textContent = b.path === '.' ? 'Доска (корень)' : b.path;
      btn.onclick = () => board.openBoard(b.path);
      bFrag.appendChild(btn);
    }
    boardsList.replaceChildren(bFrag);
  }

  el.files.querySelectorAll('button[data-path]').forEach(b => b.remove());
  const frag = document.createDocumentFragment();
  for (const d of docs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.path = d.path;
    b.textContent = d.path;
    b.onclick = () => openDoc(d.path);
    frag.appendChild(b);
  }
  el.files.insertBefore(frag, $('#newdoc'));
  syncLibrarySelection();
  return { docs, boards: boards || [] };
}

$('#newdoc').onclick = async () => {
  const name = prompt('Имя нового документа (без расширения):');
  if (!name) return;
  const path = /\.mdx?$/.test(name) ? name : name + '.md';
  try {
    await api.post('/api/doc/create', { path });
    await loadFiles();
    openDoc(path);
  } catch (e) { toast(e.message, true); }
};

$('#newboard').onclick = () => {
  $('#library').open = false;
  board.showCreateBoardDialog();
};

$('#split-to-board').onclick = async () => {
  $('#library').open = false;
  if (!st.doc) return;
  if (st.conflict) { toast('Сначала выберите версию текста', true); return; }
  if (st.dirty && !await save(true)) return;
  if (st.conflict) return;
  board.showCreateBoardDialog({ fromDoc: st.doc });
};

function clearOpenDoc() {
  if (source) { source.close(); source = null; }
  st.chat = null; sessionPair = null; st.doc = null; st.rev = null;
  st.disk = ''; st.draft = ''; st.dirty = false; st.pending = [];
  st.conflict = null; st.discussion = null;
  el.conflict.hidden = true; el.dirty.textContent = '';
}

async function openDoc(path, opts = {}) {
  if (st.saving) return false;
  $('#library').open = false;
  if (!opts.fromBoard && board?.getMode() !== 'doc') {
    if (st.dirty && !confirm('Открыть другой документ и оставить несохранённые изменения?')) return false;
  } else if (st.doc === path) {
    return true;
  } else if (st.dirty && !confirm('Открыть другой документ и оставить несохранённые изменения?')) {
    return false;
  }
  const current = ++generation;
  try {
    const d = await api.get('/api/doc?path=' + encodeURIComponent(path));
    if (generation !== current) return false;
    if (!opts.fromBoard && board?.getMode() !== 'doc') board.closeBoard();
    if (source) { source.close(); source = null; }
    st.chat = null; sessionPair = null; st.doc = path; st.rev = d.rev; st.disk = normalize(d.content); st.discussion = null;
    st.pending = restoreReview(); st.conflict = null; el.conflict.hidden = true;
    setQuestion(''); el.log.replaceChildren(); setChatBusy(true); setStatus('');
    $('#first-doc').hidden = true; cm.setOption('readOnly', false);
    $('#bold').disabled = $('#italic').disabled = false;
    const displayName = opts.cardTitle || path.split('/').pop().replace(/\.mdx?$/i, '') || path;
    el.docname.textContent = displayName;
    document.title = displayName + ' · Kupu';
    $('#filepath').textContent = path;
    setText(st.disk);
    cm.clearHistory(); selectRange(0, 0); cm.scrollTo(0, 0); refreshChip();
    if (!opts.fromBoard) syncHash(docHash(path), opts.historyMode ?? 'push');
    syncLibrarySelection();
    if (opts.fromBoard) {
      setChatBusy(false);
      return true;
    }
    const { ids } = await api.get('/api/chats?doc=' + encodeURIComponent(path));
    if (generation !== current) return true;
    if (ids.length) connect(ids[ids.length - 1]);
    else setChatBusy(false);
    return true;
  } catch (e) {
    if (generation === current) {
      if (!st.chat) setChatBusy(false);
      toast(e.message, true);
    }
    return false;
  }
}

const normalize = str => str.replace(/\r\n?/g, '\n');
const reviewKey = () => 'sumi.review.' + st.doc;

function restoreReview() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(reviewKey()));
    if (saved?.rev === st.rev) return saved.pending;
    if (typeof saved?.accepted === 'string') return changes(saved.accepted, st.disk);
  } catch {}
  return [];
}
function rememberReview(decision = false) {
  if (!st.doc || (st.dirty && !decision)) return;
  try {
    // Persist review decisions in disk coordinates without saving the user's draft.
    const pending = st.dirty && st.pending.length
      ? changes(st.draft, st.disk).reduce(rebase, st.pending)
      : st.pending;
    sessionStorage.setItem(reviewKey(), JSON.stringify({
      rev:st.rev, pending, accepted:baseline(st.disk, pending)
    }));
  } catch {}
}

function setText(value) {
  const changed = value !== st.draft;
  if (cm.getValue() !== value) {
    syncingText = true;
    try { cm.setValue(value); cm.clearHistory(); } finally { syncingText = false; }
  }
  st.draft = value;
  el.text.classList.toggle('empty', !!st.doc && !value);
  st.dirty = value !== st.disk;
  el.dirty.textContent = st.dirty ? 'Черновик' : '';
  $('#word-count').textContent = 'Слов · ' + (value.match(/\S+/g) || []).length;
  if (document.body.classList.contains('preview')) el.preview.innerHTML = MD.render(value, true);
  cm.operation(() => { if (changed) updateLayout(value); paint(); });
  rememberReview(); refreshChip();
}

// Preserve the current selection across disk edits, including insertions before it.
function adopt(value) {
  const old = st.draft, { start, end, backward } = selection(), scrollTop = cm.getScrollInfo().top;
  const edits = changes(old, value);
  function moved(offset) {
    let pos = offset;
    for (const e of edits) {
      if (pos < e.start) break;
      if (pos < e.start + e.before.length) return e.start + Math.min(pos - e.start, e.after.length);
      pos += e.after.length - e.before.length;
    }
    return pos;
  }
  st.pending = changes(baseline(old, st.pending), value);
  st.discussion = null;
  setText(value);
  selectRange(moved(start), moved(end), backward);
  cm.scrollTo(null, scrollTop); refreshChip();
}

async function save(quiet = false) {
  if (!st.doc || st.saving || st.conflict) return false;
  if (!st.dirty) return true;
  const path = st.doc;
  st.saving = true;
  try {
    // An unrelated disk edit can arrive just before save. Merge it and retry
    // once, keeping the revision check on both writes.
    for (let attempt = 0; attempt < 2; attempt++) {
      const content = st.draft;
      try {
        const r = await api.post('/api/doc', { path, content, expect_rev: st.rev });
        st.rev = r.rev; st.disk = content; setText(cm.getValue());
        if (!quiet) toast('Сохранено');
        return true;
      } catch (e) {
        if (e.status !== 409) throw e;
        reconcile(await api.get('/api/doc?path=' + encodeURIComponent(path)));
        if (st.conflict) return false;
      }
    }
    toast('Файл снова изменился. Черновик открыт в редакторе.', true);
    return false;
  } catch (e) {
    toast(e.message, true); return false;
  } finally { st.saving = false; }
}

function reconcile(d) {
  const disk = normalize(d.content);
  const combined = merge(st.disk, st.draft, disk);
  if (combined === null) {
    st.conflict = { disk, rev:d.rev };
    el.diff.innerHTML = renderDiff(st.draft, disk);
    el.conflict.hidden = false;
    return;
  }
  st.rev = d.rev; st.disk = disk;
  adopt(combined);
}

async function poll() {
  if (!st.doc || st.conflict || st.saving || st.polling) return;
  const path = st.doc, rev = st.rev, current = generation;
  const valid = () => current === generation && rev === st.rev && !st.saving && path === st.doc;
  st.polling = true;
  try {
    const url = '?path=' + encodeURIComponent(path);
    const r = await api.get('/api/doc/rev' + url);
    if (valid() && r.rev !== rev) {
      const d = await api.get('/api/doc' + url);
      if (valid()) reconcile(d);
    }
  } catch (e) { if (!chatBusy) setStatus(e.message); }
  finally { st.polling = false; }
}

// A line-level diff: trim the common prefix and suffix, show the rest. Enough
// for "what did the agent touch" without shipping a diff library.
function renderDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  let p = 0; while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0; while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  const out = [];
  const esc = t => t.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  for (let i = Math.max(0, p - 2); i < p; i++) out.push('  ' + esc(A[i]));
  for (let i = p; i < A.length - s; i++) out.push('<span class="d-del">- ' + esc(A[i]) + '</span>');
  for (let i = p; i < B.length - s; i++) out.push('<span class="d-add">+ ' + esc(B[i]) + '</span>');
  for (let i = A.length - s; i < Math.min(A.length, A.length - s + 2); i++) out.push('  ' + esc(A[i]));
  return out.join('\n') || '<span style="color:var(--dim)">различий в тексте нет — изменились только метки времени</span>';
}

function resolveConflict(useDisk) {
  const previousDisk = st.disk;
  const { disk, rev } = st.conflict;
  st.conflict = null; el.conflict.hidden = true; st.rev = rev; st.disk = disk;
  if (useDisk) {
    // The diff for review must not attribute a discarded draft to the agent.
    st.pending = changes(previousDisk, disk);
    st.discussion = null;
    setText(disk);
  } else setText(st.draft);
}
$('#take-agent').onclick = () => resolveConflict(true);
$('#keep-mine').onclick = () => resolveConflict(false);
$('#save-copy').onclick = async () => {
  const path = st.doc.replace(/\.mdx?$/, '') + '.draft-' + Date.now() + '.md';
  const current = generation;
  try {
    await api.post('/api/doc', { path, content: st.draft });
    if (generation === current && st.conflict) resolveConflict(true);
    await loadFiles(); toast('Черновик сохранён в ' + path);
  } catch (e) { toast(e.message, true); }
};

const menu = $('#review-menu');
let groups = [], active = null, hideTimer;
function hideMenu() {
  clearTimeout(hideTimer);
  menu.hidden = true; active = null;
}

let markers = [];
function paint() {
  hideMenu();
  groups = reviewGroups(st.draft, st.pending);
  $('#accept-all').hidden = $('#review-count').hidden = !groups.length;
  $('#review-count').textContent = 'Правки · ' + groups.length;
  cm.operation(() => {
    for (const marker of markers) marker.clear();
    markers = groups.map((mark, index) => {
      const from = cm.posFromIndex(mark.start);
      if (mark.after) {
        return cm.markText(from, cm.posFromIndex(mark.start + mark.after.length), {
          className:'review-mark', attributes:{'data-review':String(index)}
        });
      }
      const widget = document.createElement('span');
      widget.className = 'review-deletion'; widget.dataset.review = index;
      widget.setAttribute('aria-hidden', 'true');
      return cm.setBookmark(from, {widget, handleMouseEvents:false});
    });
    markdownView.update(st.draft, groups);
  });
}
function showMenu(mark, rect) {
  clearTimeout(hideTimer);
  active = mark;
  const removed = $('#removed');
  removed.hidden = !mark.before;
  $('#undo').disabled = !!st.conflict || st.saving;
  removed.textContent = mark.before ? 'Было: ' + mark.before : '';
  menu.hidden = false;
  menu.style.left = Math.max(6, Math.min(rect.left, innerWidth - menu.offsetWidth - 6)) + 'px';
  const below = rect.bottom + 2;
  menu.style.top = (below + menu.offsetHeight < innerHeight ? below : Math.max(4, rect.top - menu.offsetHeight)) + 'px';
}
function hoverMark(e) {
  const span = e.target.closest('[data-review]');
  if (span && groups[span.dataset.review]) {
    const rect = [...span.getClientRects()].find(r => e.clientY >= r.top && e.clientY <= r.bottom) || span.getBoundingClientRect();
    showMenu(groups[span.dataset.review], rect);
    return;
  }
  queueHide();
}
function queueHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { if (!menu.matches(':hover, :focus-within')) hideMenu(); }, 200);
}
el.text.addEventListener('pointermove', hoverMark);
el.text.addEventListener('pointerup', hoverMark);
el.text.addEventListener('pointerleave', queueHide);
menu.onpointerenter = () => clearTimeout(hideTimer);
menu.onpointerleave = queueHide;
cm.on('scroll', hideMenu);
window.addEventListener('resize', hideMenu);
let nextMark = 0;
$('#review-count').onclick = () => {
  setPreview(false);
  const index = nextMark++ % groups.length, group = groups[index];
  const pos = cm.posFromIndex(group.start);
  cm.scrollIntoView(pos, 45);
  requestAnimationFrame(() => {
    if (groups[index] !== group) return;
    showMenu(group, cm.charCoords(pos, 'window'));
    $('#accept').focus();
  });
};
function acceptReview(first, count) {
  st.pending.splice(first, count);
  paint(); rememberReview(true);
  if (document.body.classList.contains('preview')) $('#toggle-preview').focus();
  else cm.focus();
}
$('#accept').onclick = () => {
  if (active) acceptReview(active.first, active.count);
};
$('#accept-all').onclick = () => acceptReview(0, st.pending.length);
$('#undo').onclick = async () => {
  if (!active || st.saving || st.conflict) return;
  const mark = active, clean = !st.dirty;
  st.pending.splice(mark.first, mark.count);
  st.pending = rebase(st.pending, { start:mark.start, before:mark.after, after:mark.before });
  st.discussion = null;
  setText(revert(st.draft, mark));
  cm.focus();
  if (clean) await save(true);
};
$('#discuss').onclick = () => {
  if (!active) return;
  const mark = active;
  selectRange(mark.start, mark.start + mark.after.length);
  st.discussion = { start:mark.start, end:mark.start + mark.after.length, text:mark.after || mark.before, before:mark.before, deleted:!mark.after };
  refreshChip(); hideMenu();
  if (board?.getMode() === 'card-edit' && board.getActiveCardId()) {
    boardChat?.openForExcerpt({
      type: 'excerpt',
      id: board.getActiveCardId(),
      text: st.discussion.text,
      start: st.discussion.start,
      end: st.discussion.end,
    });
    return;
  }
  toggleChat(true); el.q.focus();
};

const selectionAskBox = $('#selection-ask');
const selectionAskBtn = $('#selection-ask-btn');
function hideEditorSelectionAsk() {
  if (board?.getMode() === 'card-edit' && selectionAskBox) selectionAskBox.hidden = true;
}
function updateEditorSelectionAsk() {
  if (board?.getMode() !== 'card-edit' || !selectionAskBox) return;
  const ex = excerptNow();
  if (!ex || document.body.classList.contains('preview')) {
    selectionAskBox.hidden = true;
    return;
  }
  const coords = cm.cursorCoords(cm.getCursor('from'), 'window');
  if (!coords) {
    selectionAskBox.hidden = true;
    return;
  }
  selectionAskBox.hidden = false;
  const bw = selectionAskBox.offsetWidth || 98;
  const bh = selectionAskBox.offsetHeight || 32;
  const left = Math.max(8, Math.min(Math.round(coords.left), innerWidth - bw - 8));
  const top = Math.max(8, Math.round(coords.top - bh - 8));
  selectionAskBox.style.left = left + 'px';
  selectionAskBox.style.top = top + 'px';
}
function askFromEditorSelection() {
  if (board?.getMode() !== 'card-edit') return false;
  const cardId = board.getActiveCardId();
  const ex = excerptNow();
  if (!cardId || !ex) return false;
  if (selectionAskBox) selectionAskBox.hidden = true;
  boardChat?.openForExcerpt({
    type: 'excerpt',
    id: cardId,
    text: ex.text,
    start: ex.start,
    end: ex.end,
  });
  return true;
}
selectionAskBtn?.addEventListener('click', () => {
  if (board?.getMode() === 'card-edit') askFromEditorSelection();
});
$('#ask-card-editor')?.addEventListener('click', () => {
  if (board?.getMode() !== 'card-edit') return;
  const cardId = board.getActiveCardId();
  if (!cardId) return;
  if (!askFromEditorSelection()) {
    boardChat?.openForCard(cardId, { place: 'dock' });
  }
});
cm.on('cursorActivity', updateEditorSelectionAsk);
cm.on('scroll', hideEditorSelectionAsk);

// -------------------------------------------------------------- chat ----
function setStatus(msg, busy) { el.status.textContent = msg; el.status.classList.toggle('busy', !!busy); }

function excerptNow() {
  const {start:s, end:e} = selection();
  const text = cm.getSelection();
  if (!text.trim()) return null;
  return { text, start: s, end: e };
}

// Highlight is context, not a hidden state: it is always visible in the chip,
// so a question is never silently asked about a stale selection.
function refreshChip() {
  const ex = st.discussion || excerptNow();
  if (!ex) { el.chip.classList.remove('on'); return; }
  el.chip.textContent = (ex.deleted ? 'Удалено · ' : 'Фрагмент · ') + ex.text.trim().slice(0, 70).replace(/\s+/g, ' ');
  el.chip.classList.add('on');
}

el.text.addEventListener('pointerdown', () => { st.discussion = null; });
el.text.addEventListener('keydown', () => { st.discussion = null; });
cm.on('cursorActivity', refreshChip);
el.text.addEventListener('keyup', e => { if (e.shiftKey || e.metaKey || e.altKey) refreshChip(); });
el.text.addEventListener('mouseup', refreshChip);
el.text.addEventListener('click', refreshChip);

function renderTurns(turns, suggestions, error, harness, excerpt) {
  const scrollTop = el.log.scrollTop;
  const follow = el.log.scrollHeight - scrollTop - el.log.clientHeight < 32;
  el.log.innerHTML = '';
  for (const t of turns) {
    const d = document.createElement('div');
    d.className = 'turn ' + t.role;
    const who = document.createElement('div'); who.className = 'who';
    who.textContent = t.role === 'human' ? 'ты' : (t.role === 'agent' ? [t.harness || harness, t.model].filter(Boolean).join(' · ') : 'Kupu');
    const body = document.createElement('div'); body.className = 'body';
    if (t.role === 'agent') { body.classList.add('md'); body.innerHTML = MD.render(t.text); }
    else if (t.role === 'human' && t.text.startsWith('Файл: ') && t.text.includes('\nЗапрос: ')) {
      const end = t.text.lastIndexOf('\n\n---\nТы — редактор текста в ');
      body.textContent = t.text.slice(t.text.indexOf('\nЗапрос: ') + '\nЗапрос: '.length, end < 0 ? undefined : end);
    } else body.textContent = t.text;
    d.append(who, body);
    el.log.appendChild(d);
  }
  // A failed turn would otherwise be silent: can_send is true for a failure
  // too, so the spinner stops and the button returns with no explanation.
  if (error) {
    const d = document.createElement('div');
    d.className = 'turn system';
    const who = document.createElement('div'); who.className = 'who'; who.textContent = 'Kupu';
    const body = document.createElement('div'); body.className = 'body';
    body.textContent = error;
    d.append(who, body);
    el.log.appendChild(d);
  }
  for (const s of suggestions || []) el.log.appendChild(suggestionCard(s, excerpt));
  el.log.scrollTop = follow ? el.log.scrollHeight : scrollTop;
}

function suggestionCard(s, original) {
  const box = document.createElement('div'); box.className = 'sugg';
  const pre = document.createElement('pre'); pre.textContent = s.replacement;
  const row = document.createElement('div'); row.className = 'row';
  const apply = document.createElement('button'); apply.className = 'act'; apply.textContent = 'вставить в выделение';
  apply.onclick = () => {
    if (!original || st.draft.slice(s.start, s.end) !== original.text) {
      const ex = excerptNow();
      if (!ex) { toast('Выделите место для этого варианта', true); return; }
      insertAt(ex.start, ex.end, s.replacement);
      return;
    }
    insertAt(s.start, s.end, s.replacement);
  };
  const copy = document.createElement('button'); copy.className = 'ghost'; copy.textContent = 'копировать';
  copy.onclick = () => { navigator.clipboard.writeText(s.replacement); toast('скопировано'); };
  row.append(apply, copy);
  box.append(pre, row);
  return box;
}
function insertAt(start, end, text) {
  const value = st.draft.slice(0, start) + text + st.draft.slice(end);
  adopt(value);
  selectRange(start, start + text.length);
  cm.focus();
}

let source = null;
let sessionPair = null;
let chatBusy = false;
let loadingModels = false;
let modelRequest = 0;

function setChatBusy(busy) {
  chatBusy = busy;
  el.harness.disabled = busy || !el.harness.value;
  el.model.disabled = busy || loadingModels || !el.harness.value;
  el.send.disabled = busy || loadingModels || !el.model.value;
}

function continuesSession() {
  return st.chat && sessionPair?.harness === el.harness.value && sessionPair.model === el.model.value;
}

function showPairStatus() {
  if (!chatBusy) setStatus(sessionPair && !continuesSession() ? 'Следующий ответ даст выбранная модель.' : '');
}

function selectValue(select, value) {
  if (!value) return;
  if (![...select.options].some(o => o.value === value)) select.add(new Option(value, value));
  select.value = value;
}

function connect(id) {
  if (source) source.close();
  st.chat = id; sessionPair = null; setChatBusy(true);
  source = new EventSource('/api/chats/' + encodeURIComponent(id) + '/events');
  source.addEventListener('chat', e => {
    if (st.chat !== id) return;
    const v = JSON.parse(e.data);
    if (sessionPair?.harness !== v.harness || sessionPair?.model !== v.model) {
      sessionPair = {harness:v.harness, model:v.model};
      selectValue(el.harness, v.harness);
      selectValue(el.model, v.model);
      loadModels(false, v.model);
    }
    setChatBusy(!v.can_send);
    if (chatBusy) setStatus('Агент думает…', true);
    else showPairStatus();
    renderTurns(v.turns, v.suggestions, v.error, v.harness, v.suggestion_excerpt);
    if (v.can_send) poll();
  });
  source.onerror = () => { setStatus('соединение потеряно, переподключаюсь…', true); };
}

async function send() {
  if (el.send.disabled) return;
  let question = el.q.value.trim();
  if (!question) return;
  if (!st.doc) { toast('Сначала открой документ', true); return; }
  if (!st.chat && (!el.harness.value || !el.model.value)) { toast('Выбери агента и модель', true); return; }
  if (st.conflict) { toast('Сначала выберите версию текста', true); return; }
  const original = el.q.value;
  const current = generation;
  const context = st.discussion || excerptNow();
  const excerpt = context?.deleted ? null : context;
  if (context?.before && !context.deleted) question += '\n\nДо этой правки: «' + context.before + '»';
  if (context?.deleted) question += '\n\nУточнение об удалённом фрагменте: «' + context.text + '»';

  setChatBusy(true);
  try {
    if (st.dirty && !await save(true)) { setChatBusy(false); return; }
    if (generation !== current) return;
    if (excerpt && st.draft.slice(excerpt.start, excerpt.end) !== excerpt.text) {
      setChatBusy(false);
      toast('Фрагмент изменился. Выделите его заново.', true);
      return;
    }
    setQuestion('');
    setStatus('Агент думает…', true);
    if (st.chat) {
      await api.post('/api/chats/' + encodeURIComponent(st.chat) + '/send', { question, excerpt, harness:el.harness.value, model:el.model.value });
    } else {
      const { id } = await api.post('/api/chats', {
        doc: st.doc, harness: el.harness.value, model: el.model.value, question, excerpt });
      if (generation === current) connect(id);
    }
  } catch (e) {
    if (generation !== current) return;
    setQuestion(original);
    setChatBusy(false); showPairStatus();
    toast(e.message, true);
  }
}
$('#ask').onsubmit = e => { e.preventDefault(); send(); };
el.q.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
$('#newchat').onclick = async () => {
  if (st.chat) { try { await api.del('/api/chats/' + encodeURIComponent(st.chat)); } catch {} }
  if (source) source.close();
  st.chat = null; sessionPair = null; el.log.replaceChildren(); setStatus(''); setChatBusy(false);
  toast('новый диалог');
};

// --------------------------------------------------------- harnesses ----
async function loadHarnesses() {
  const { harnesses } = await api.get('/api/harnesses');
  const usable = harnesses.filter(h => h.usable);
  const selected = el.harness.value;
  el.harness.replaceChildren(...usable.map(h => new Option(h.id, h.id)));
  selectValue(el.harness, selected);
  if (!el.harness.value) {
    el.harness.add(new Option('Харнесс', ''));
    setChatBusy(chatBusy);
    toast('Ни один CLI-агент не найден в PATH', true);
    return;
  }
  await loadModels(false, el.model.value);
}

async function loadModels(refresh, preferred = '') {
  const harness = el.harness.value;
  if (!harness) return;
  const request = ++modelRequest;
  loadingModels = true;
  el.model.replaceChildren(new Option(preferred || 'Модели…', preferred));
  setChatBusy(chatBusy);
  try {
    const r = await api.get('/api/harnesses/' + encodeURIComponent(harness) + '/models' + (refresh ? '?refresh=1' : ''));
    if (request !== modelRequest) return;
    el.model.replaceChildren(...(r.models || []).map(m => new Option(m, m)));
    selectValue(el.model, preferred || r.default);
  } catch (e) {
    if (request !== modelRequest) return;
    toast(e.message, true);
  } finally {
    if (request === modelRequest) {
      if (!el.model.value) el.model.replaceChildren(new Option('Модель', ''));
      const refreshOption = new Option('Обновить список…', '');
      refreshOption.dataset.refresh = 'true';
      el.model.add(refreshOption);
      el.model.dataset.selected = el.model.value;
      loadingModels = false;
      setChatBusy(chatBusy); showPairStatus();
    }
  }
}
el.harness.onchange = () => loadModels(false);
el.model.onchange = () => {
  if (el.model.selectedOptions[0]?.dataset.refresh) {
    loadModels(true, el.model.dataset.selected);
  } else {
    el.model.dataset.selected = el.model.value;
    setChatBusy(chatBusy); showPairStatus();
  }
};

const themeButton = $('#theme-toggle');
function renderTheme() {
  const dark = document.documentElement.dataset.theme === 'dark';
  themeButton.textContent = dark ? '☀' : '☾';
  const action = dark ? 'Включить светлую тему' : 'Включить тёмную тему';
  themeButton.title = action;
  themeButton.setAttribute('aria-label', action);
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--paper').trim();
}
themeButton.onclick = () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('sumi.theme', theme); } catch {}
  renderTheme();
};
renderTheme();

function fitQuestion() {
  if (!el.q.clientWidth) return;
  el.q.style.height = 'auto';
  el.q.style.height = el.q.scrollHeight + 'px';
}
function setQuestion(text) {
  el.q.value = text;
  fitQuestion();
}
el.q.addEventListener('input', fitQuestion);
new ResizeObserver(fitQuestion).observe($('#chat'));

const chat = $('#chat');
const splitter = $('#splitter');
const compact = matchMedia('(max-width: 760px)');
let desktopChatOpen = true;
let preferredWidth = null;
try {
  const stored = Number(localStorage.getItem('sumi.console.width'));
  if (Number.isFinite(stored) && stored > 0) preferredWidth = stored;
} catch {}

function sizeConsole(requested = preferredWidth, persist = false) {
  if (compact.matches) return;
  const min = 284;
  const max = innerWidth - 420;
  const width = Math.round(Math.min(max, Math.max(min, requested ?? innerWidth * 0.34)));
  document.documentElement.style.setProperty('--chat-width', width + 'px');
  splitter.setAttribute('aria-valuemin', min);
  splitter.setAttribute('aria-valuemax', max);
  splitter.setAttribute('aria-valuenow', width);
  splitter.setAttribute('aria-valuetext', width + ' пикселей');
  if (persist) {
    preferredWidth = width;
    try { localStorage.setItem('sumi.console.width', String(width)); } catch {}
  }
}

function toggleChat(show) {
  if (show && document.body.classList.contains('focus-mode')) setFocusMode(false);
  if (!compact.matches) desktopChatOpen = show;
  chat.hidden = !show;
  $('#chat-toggle').setAttribute('aria-expanded', String(show));
  hideMenu();
  if (show) {
    sizeConsole(); fitQuestion();
    el.log.scrollTop = el.log.scrollHeight;
  }
}
function closeChat() {
  toggleChat(false);
  $('#chat-toggle').focus();
}
$('#chat-toggle').onclick = () => {
  if (!chat.hidden) return closeChat();
  toggleChat(true); el.q.focus();
};
$('#close-chat').onclick = closeChat;
chat.addEventListener('keydown', e => {
  if (e.key === 'Escape' && compact.matches && !e.isComposing) closeChat();
});

let drag = null;
splitter.onpointerdown = e => {
  if (!e.isPrimary || e.button !== 0) return;
  drag = { id:e.pointerId, x:e.clientX, width:chat.getBoundingClientRect().width };
  splitter.setPointerCapture(e.pointerId);
  document.body.classList.add('resizing');
  hideMenu();
};
splitter.onpointermove = e => {
  if (drag?.id === e.pointerId) sizeConsole(drag.width + drag.x - e.clientX);
};
splitter.onpointerup = e => {
  if (drag?.id === e.pointerId) sizeConsole(drag.width + drag.x - e.clientX, true);
};
splitter.onlostpointercapture = () => {
  drag = null;
  document.body.classList.remove('resizing');
  sizeConsole();
};
splitter.onkeydown = e => {
  const width = chat.getBoundingClientRect().width;
  const step = e.shiftKey ? 80 : 16;
  const widths = { ArrowLeft:width + step, ArrowRight:width - step, Home:0, End:innerWidth };
  if (!Object.hasOwn(widths, e.key)) return;
  e.preventDefault();
  sizeConsole(widths[e.key], true); hideMenu();
};
window.addEventListener('resize', () => sizeConsole());
compact.addEventListener('change', () => {
  const hadFocus = chat.contains(document.activeElement);
  toggleChat(!compact.matches && desktopChatOpen);
  if (hadFocus && chat.hidden) $('#chat-toggle').focus();
});
new ResizeObserver(() => { cm.refresh(); hideMenu(); }).observe($('#sheet'));
toggleChat(!compact.matches);
$('#first-doc').onclick = () => $('#newdoc').click();
el.save.onclick = () => save();
function setPreview(preview) {
  hideMenu();
  document.body.classList.toggle('preview', preview);
  $('#toggle-preview').setAttribute('aria-pressed', String(preview));
  if (preview) el.preview.innerHTML = MD.render(st.draft, true);
  else cm.refresh();
}
const writingTools = $('#writing-tools');
$('#source-mode').onclick = () => {
  const source = $('#source-mode').getAttribute('aria-pressed') !== 'true';
  $('#source-mode').setAttribute('aria-pressed', String(source));
  writingTools.open = false;
  setPreview(false);
  markdownView.setSource(source);
  cm.focus();
};
let headings = [];
function updateLayout(value) {
  const layout = manuscriptLayout(value);
  headings = layout.headings;
  let line = 0;
  cm.eachLine(handle => {
    const spaced = layout.spaced.has(line++);
    if (spaced && !handle.wrapClass) cm.addLineClass(handle, 'wrap', 'prose-break');
    else if (!spaced && handle.wrapClass) cm.removeLineClass(handle, 'wrap', 'prose-break');
  });
  if (writingTools.open) renderOutline();
}
function renderOutline() {
  $('#outline').hidden = !headings.length;
  $('#outline div').replaceChildren(...headings.map(h => {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = h.title;
    button.style.setProperty('--depth', h.level - 1);
    button.onclick = () => {
      writingTools.open = false;
      const heading = el.preview.querySelector('[data-line="' + h.line + '"]');
      if (document.body.classList.contains('preview') && heading) {
        heading.scrollIntoView({block:'start'});
        heading.tabIndex = -1; heading.focus({preventScroll:true});
      } else {
        setPreview(false);
        const pos = {line:h.line, ch:0};
        cm.focus(); cm.setCursor(pos); cm.scrollIntoView(pos, 40);
      }
    };
    return button;
  }));
}
writingTools.ontoggle = () => { if (writingTools.open) renderOutline(); };

function setFocusMode(on) {
  writingTools.open = false;
  document.body.classList.toggle('focus-mode', on);
  $('#leave-focus').hidden = !on;
  hideMenu(); cm.refresh();
  if (document.body.classList.contains('preview')) {
    (on ? $('#leave-focus') : $('#toggle-preview')).focus();
  } else cm.focus();
}
$('#focus-mode').onclick = () => setFocusMode(true);
$('#leave-focus').onclick = () => setFocusMode(false);

function emphasis(marker) {
  if (!st.doc) return;
  writingTools.open = false;
  if (document.body.classList.contains('preview')) setPreview(false);
  const {start, end, backward} = selection();
  const left = st.draft.slice(Math.max(0, start - 3), start).match(/\*+$/)?.[0].length || 0;
  const right = st.draft.slice(end, end + 3).match(/^\*+/)?.[0].length || 0;
  const wrapped = marker.length === 2 ? left >= 2 && right >= 2 : left % 2 && right % 2;
  const selected = st.draft.slice(start, end);
  const from = wrapped ? start - marker.length : start;
  const to = wrapped ? end + marker.length : end;
  const replacement = wrapped ? selected : marker + selected + marker;
  const inner = wrapped ? from : start + marker.length;
  cm.focus();
  cm.operation(() => {
    cm.replaceRange(replacement, cm.posFromIndex(from), cm.posFromIndex(to), 'format');
    selectRange(inner, inner + selected.length, backward);
  });
}
$('#bold').onclick = () => emphasis('**');
$('#italic').onclick = () => emphasis('*');
const modLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
$('#bold kbd').textContent = modLabel + 'B';
$('#italic kbd').textContent = modLabel + 'I';
cm.addKeyMap({
  'Cmd-B':() => emphasis('**'), 'Ctrl-B':() => emphasis('**'),
  'Cmd-I':() => emphasis('*'), 'Ctrl-I':() => emphasis('*'),
  'Cmd-S':() => save(), 'Ctrl-S':() => save(),
  'Cmd-P':() => setPreview(true), 'Ctrl-P':() => setPreview(true),
  'Cmd-Enter':() => { if (!askFromEditorSelection()) return CodeMirror.Pass; },
  'Ctrl-Enter':() => { if (!askFromEditorSelection()) return CodeMirror.Pass; },
  Tab:false, 'Shift-Tab':false, Esc:false,
});

$('#toggle-preview').onclick = () => setPreview(!document.body.classList.contains('preview'));
document.addEventListener('keydown', e => {
  if (e.defaultPrevented) return;
  if (e.key === 'Escape') {
    if (document.body.classList.contains('focus-mode') && !document.querySelector('details[open]') && menu.hidden) setFocusMode(false);
    hideMenu();
    document.querySelectorAll('details[open]').forEach(d => { d.open = false; });
    return;
  }
  if (!(e.metaKey || e.ctrlKey)) return;
  const inBoardView = board?.getMode() === 'board' || board?.getMode() === 'read';
  if (inBoardView) return;
  if (e.key === 's') { e.preventDefault(); save(); }
  if (e.key === 'p' && !e.shiftKey) { e.preventDefault(); $('#toggle-preview').click(); }
});
document.addEventListener('pointerdown', e => {
  document.querySelectorAll('details[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; });
  if (!menu.contains(e.target) && !el.text.contains(e.target)) hideMenu();
});
cm.on('changes', () => {
  if (syncingText) return;
  const value = cm.getValue();
  if (value === st.draft) return;
  st.pending = rebase(st.pending, singleChange(st.draft, value));
  st.discussion = null;
  setText(value);
});
window.addEventListener('beforeunload', e => { if (st.dirty) { e.preventDefault(); e.returnValue = ''; } });

board = createBoardController({
  api,
  toast,
  syncHash,
  openCardFile: (docPath, meta) => openDoc(docPath, { fromBoard: true, cardTitle: meta?.title }),
  openDoc: (docPath) => openDoc(docPath),
  refreshLibrary: loadFiles,
  canLeaveDoc: () => {
    if (st.saving) return false;
    if (st.dirty && !confirm('Открыть доску и оставить несохранённые изменения?')) return false;
    return true;
  },
  onModeChange: (mode) => {
    const askCardBtn = $('#ask-card-editor');
    if (askCardBtn) askCardBtn.hidden = mode !== 'card-edit';
    if (mode === 'board' || mode === 'read') {
      if (st.doc) clearOpenDoc();
      if (document.body.classList.contains('focus-mode')) setFocusMode(false);
      hideMenu();
      setPreview(false);
    } else {
      requestAnimationFrame(() => cm.refresh());
    }
    syncLibrarySelection();
  },
});

boardChat = createBoardChatController({
  api,
  toast,
  getBoardApi: () => board,
  onAgentMaybeEditedCard: () => {
    if (board?.getMode() === 'card-edit' && st.doc) {
      poll();
    }
  },
});
board.setBoardChat(boardChat);

async function leaveCardToBoard(historyMode = 'push') {
  if (st.saving) return false;
  if (st.conflict) {
    toast('Сначала выберите версию текста', true);
    el.conflict.scrollIntoView({ block: 'nearest' });
    return false;
  }
  if (st.dirty) {
    const saved = await save(true);
    if (!saved || st.conflict) return false;
  }
  clearOpenDoc();
  await board.returnFromCard({ historyMode });
  return true;
}

$('#board-back').onclick = () => leaveCardToBoard('push');

let hashNavBusy = false;
async function handleHashNavigation() {
  if (hashNavBusy) return;
  const targetHash = location.hash || '';
  if (targetHash === currentHash) return;
  hashNavBusy = true;
  try {
    const parsed = parseLocationHash(targetHash);
    const mode = board.getMode();
    const activeBoard = board.getActiveBoardPath();

    // Returning from a board card to its own board (e.g., browser Back): save first.
    if (mode === 'card-edit' && parsed?.type === 'board' && parsed.path === activeBoard) {
      const ok = await leaveCardToBoard('none');
      if (!ok) revertHash();
      else currentHash = targetHash;
      return;
    }

    if (st.saving) {
      revertHash();
      return;
    }
    if (st.conflict) {
      toast('Сначала выберите версию текста', true);
      el.conflict.scrollIntoView({ block: 'nearest' });
      revertHash();
      return;
    }

    if (parsed?.type === 'doc') {
      if (mode === 'doc' && st.doc === parsed.path) {
        currentHash = targetHash;
        return;
      }
      const ok = await openDoc(parsed.path, { historyMode: 'none' });
      if (!ok) revertHash();
      else currentHash = targetHash;
    } else if (parsed?.type === 'board') {
      if ((mode === 'board' || mode === 'read') && activeBoard === parsed.path) {
        currentHash = targetHash;
        return;
      }
      const ok = await board.openBoard(parsed.path, { historyMode: 'none' });
      if (!ok) revertHash();
      else currentHash = targetHash;
    } else if (parsed?.type === 'card') {
      if (mode === 'card-edit' && activeBoard === parsed.boardPath && board.getActiveCardId() === parsed.cardId) {
        currentHash = targetHash;
        return;
      }
      const ok = await board.openBoardCard(parsed.boardPath, parsed.cardId, { historyMode: 'none' });
      if (!ok) revertHash();
      else currentHash = targetHash;
    } else {
      revertHash();
    }
  } finally {
    hashNavBusy = false;
    if ((location.hash || '') !== currentHash) {
      // A newer hash arrived while we were busy.
      handleHashNavigation();
    }
  }
}

window.addEventListener('hashchange', handleHashNavigation);
window.addEventListener('popstate', handleHashNavigation);

async function boot() {
  loadHarnesses().catch(e => toast(e.message, true));
  const { docs, boards } = await loadFiles();
  const parsed = parseLocationHash(location.hash);
  if (parsed?.type === 'card') {
    const ok = await board.openBoardCard(parsed.boardPath, parsed.cardId, { skipDirtyCheck: true, historyMode: 'replace' });
    if (!ok && docs[0]?.path) await openDoc(docs[0].path, { historyMode: 'replace' });
  } else if (parsed?.type === 'board') {
    await board.openBoard(parsed.path, { skipDirtyCheck: true, historyMode: 'replace' });
  } else if (parsed?.type === 'doc') {
    await openDoc(parsed.path, { historyMode: 'replace' });
  } else if (docs[0]?.path) {
    await openDoc(docs[0].path, { historyMode: 'replace' });
  } else if (boards[0]?.path) {
    await board.openBoard(boards[0].path, { skipDirtyCheck: true, historyMode: 'replace' });
  }
  $('#first-doc').hidden = !!st.doc || board.getMode() !== 'doc';
}
boot().catch(e => toast(e.message, true));
setInterval(() => {
  poll();
  board.poll();
}, 1500);
