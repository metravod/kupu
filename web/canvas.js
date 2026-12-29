// DOM controller for the stage-1 board canvas, spine order panel,
// read-only assembled text view, and board/card dialogs.
// Uses pure geometry and immutable transforms from ./board.mjs.

import {
  CARD_KINDS,
  cardRect,
  allCardRects,
  zoomAround,
  applyWheel,
  screenToWorld,
  hitCard,
  computeFitView,
  revealRect,
  spineEdgePath,
  linkEdgePath,
  liveLinkPath,
  findFreePosition,
  moveCard,
  reorderSpine,
  includeInSpine,
  excludeFromSpine,
  setCardLinks,
  addLink,
  attachNewCard,
  changeCardKind,
  placeUnplacedCard,
  setCardUrl,
  tidyBoardLayout,
  cardPositionsSnapshot,
  positionsChanged,
  canRestorePositions,
  restoreCardPositions,
  cardDocPath,
  boardDisplayName,
  defaultBoardPathFromDoc,
  validateHttpUrl,
  formatCardMarkdown,
  sliceAssembledText,
  assembledTextFingerprint,
  boardHash,
  boardCardHash,
  ANALYSIS_HARNESSES,
  linkedSectionsForSource,
  analysisPairsToTrigger,
  buildAnalyzeRequest,
  analysisBadge,
  summarizeCardAnalyses,
  placeAnalysisTooltip,
  humanizeAnalysisError,
  createSaveQueue,
} from './board.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  board: 'M3 4h7v9H3zM14 4h7v5h-7zM14 13h7v7h-7zM3 17h7v3H3z',
  file: 'M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h6',
  note: 'M4 3h16v12l-6 6H4zM14 21v-6h6M8 8h8M8 12h4',
  link: 'M9 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M15 10a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2',
  cut: 'M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0M8 8l13 13M8 16L21 3',
  more: 'M5 12h.1m6.9 0h.1m6.9 0h.1',
  grip: 'M9 5h.1M15 5h.1M9 12h.1M15 12h.1M9 19h.1M15 19h.1',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
  down: 'M6 9l6 6 6-6',
  back: 'M20 12H4m7-7-7 7 7 7',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  close: 'M6 6l12 12M18 6 6 18',
  export: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  fit: 'M3 9V4h6M15 4h6v5M21 15v5h-6M9 20H3v-5',
  tidy: 'M3 5h7v5H3zM14 5h7v5h-7zM3 14h7v5H3zM14 14h7v5h-7z',
  keyboard: 'M2 5h20v14H2zM6 9h.2m3.8 0h.2m3.8 0h.2m3.8 0h.2M6 12h.2m3.8 0h.2m3.8 0h.2m3.8 0h.2M8 15.5h8',
  check: 'M4 12l5 5L20 6',
  oppose: 'M2 8h13l-4-4M22 16H9l4 4M15 8l-4 4M9 16l4-4',
  partial: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 3v18M15 6v12M18 8v8',
  time: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
  busy: 'M5 5a10 10 0 1 1-3 7',
  error: 'M12 3 2 21h20ZM12 10v4m0 3v.2',
  outside: 'M5 3h10l4 4v5M5 3v18h6m3-4h8',
  edit: 'M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4',
  trash: 'M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14',
  inbox: 'M3 12l2-7h14l2 7v7H3zM3 12h5l2 3h4l2-3h5',
  external: 'M14 4h6v6M10 14 20 4M20 14v6H4V4h6',
  spark: 'M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z',
  quote: 'M7 7h4v5H7zM14 7h4v5h-4zM7 12c0 3 2 5 4 5M14 12c0 3 2 5 4 5',
};

const KIND_META = {
  section: { icon: 'file', label: 'Раздел' },
  note: { icon: 'note', label: 'Заметка' },
  source: { icon: 'link', label: 'Источник' },
  cut: { icon: 'cut', label: 'Вырезанный кусок' },
};

function makeIcon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('stroke-width', name === 'more' || name === 'grip' ? '3.8' : '1.8');
  svg.dataset.icon = name;
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.file);
  svg.appendChild(path);
  return svg;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv != null) node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith('on') && typeof v === 'function') {
      node[k] = v;
    } else if (v === true) {
      node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const ch of children.flat()) {
    if (ch == null || ch === false) continue;
    node.appendChild(typeof ch === 'string' ? document.createTextNode(ch) : ch);
  }
  return node;
}

function padIndex(i) {
  return String(i + 1).padStart(2, '0');
}

function setButtonContent(button, iconName, label, size = 16) {
  button.replaceChildren(makeIcon(iconName, size));
  if (label) {
    const span = document.createElement('span');
    span.textContent = label;
    button.appendChild(span);
  }
}

export function createBoardController(deps) {
  const { api, toast, openCardFile, openDoc, refreshLibrary, onModeChange, canLeaveDoc, syncHash } = deps;
  const $ = (s) => document.querySelector(s);

  const dom = {
    desk: $('#desk'),
    plane: $('#plane'),
    world: $('#world'),
    wires: $('#wires'),
    cards: $('#cards'),
    empty: $('#board-empty'),
    order: $('#order'),
    orderBtn: $('#order-btn'),
    orderList: $('#order-list'),
    unplacedBtn: $('#unplaced-btn'),
    zoomBox: $('#board-zoom'),
    zoomOut: $('#zoom-out'),
    zoomPct: $('#zoom-pct'),
    zoomIn: $('#zoom-in'),
    zoomFit: $('#zoom-fit'),
    tidyBtn: $('#board-tidy'),
    legend: $('#board-legend'),
    keysBtn: $('#board-keys'),
    reader: $('#reader'),
    reading: $('#reading'),
    modes: $('#board-modes'),
    canvasBtn: $('#board-canvas-btn'),
    readBtn: $('#board-read-btn'),
    boardName: $('#board-name'),
    backBtn: $('#board-back'),
    newCardBtn: $('#board-new-card'),
    buildBtn: $('#board-build'),
    modal: $('#board-modal'),
    modalClose: $('#board-modal-close'),
    modalBody: $('#board-modal-body'),
    tip: $('#board-tip'),
    ctxMenu: $('#board-ctx-menu'),
    menuScrim: $('#board-menu-scrim'),
    selectionAsk: $('#selection-ask'),
    selectionAskBtn: $('#selection-ask-btn'),
  };
  let boardChat = null;

  // Populate static button icons.
  setButtonContent(dom.canvasBtn, 'board', 'Доска');
  setButtonContent(dom.readBtn, 'file', 'Сплошной текст');
  setButtonContent(dom.newCardBtn, 'plus', 'Карточка', 17);
  setButtonContent(dom.buildBtn, 'export', 'Собрать .md');
  setButtonContent(dom.backBtn, 'back', 'На доску');
  dom.orderBtn.replaceChildren(makeIcon('list'), el('span', { text: 'Порядок разделов' }), makeIcon('down', 15));
  dom.zoomOut.replaceChildren(makeIcon('minus'));
  dom.zoomIn.replaceChildren(makeIcon('plus'));
  dom.zoomFit.replaceChildren(makeIcon('fit'));
  setButtonContent(dom.tidyBtn, 'tidy', 'Разложить по порядку');
  dom.keysBtn.replaceChildren(makeIcon('keyboard', 18));
  dom.modalClose.replaceChildren(makeIcon('close', 18));

  const saveQueue = createSaveQueue();

  const state = {
    mode: 'doc',          // 'doc' | 'board' | 'read' | 'card-edit'
    originMode: 'board',  // where to return when leaving card-edit
    path: null,           // active board path
    rev: null,            // latest board.json rev (string)
    board: null,          // board.json object
    cards: {},            // { [id]: { title, preview, missing, error? } }
    unplaced: [],         // [{ id, title, preview, error? }]
    analyses: [],         // [{ card, section, state, stale, read, relation, what, effect, error?, fetch_error? }]
    sizes: new Map(),     // measured { w, h } per card id
    view: { dx: 0, dy: 0, zoom: 1 },
    readerScroll: 0,
    readerText: '',
    readerRanges: [],
    readerFingerprint: '',
    activeCardId: null,
    hoveredId: null,
    tipTimer: null,
    tipCardId: null,
    openAnalysisModal: null, // { cardId, sectionId, contentEl, tabsEl, rerunBtn, detailReq }
    drag: null,
    ignoreClickUntil: 0,
    nudgeTimer: null,
    pendingNudge: null,
    polling: false,
    conflictOpen: false,
    fingerprint: '',
    loadGen: 0,
    needsFitOnReturn: false,
    lastLayoutUndo: null,
    bornIds: new Set(),
    refIds: new Set(),
    menuReturnFocus: null,
    pendingSelectionExcerpt: null,
  };

  const modelsCache = new Map();

  function getAnalysisHarness() {
    try {
      const saved = localStorage.getItem('kupu.analysis.harness');
      if (ANALYSIS_HARNESSES.includes(saved)) return saved;
    } catch {}
    return 'codex';
  }

  function setAnalysisHarness(harness) {
    if (!ANALYSIS_HARNESSES.includes(harness)) return;
    try {
      localStorage.setItem('kupu.analysis.harness', harness);
    } catch {}
  }

  function getAnalysisModel(harness) {
    try {
      return localStorage.getItem('kupu.analysis.model.' + harness) || '';
    } catch {}
    return '';
  }

  function setAnalysisModel(harness, model) {
    try {
      if (model) localStorage.setItem('kupu.analysis.model.' + harness, model);
      else localStorage.removeItem('kupu.analysis.model.' + harness);
    } catch {}
  }

  async function loadAnalysisModels(harness) {
    if (modelsCache.has(harness)) return modelsCache.get(harness);
    try {
      const res = await api.get('/api/harnesses/' + encodeURIComponent(harness) + '/models');
      const models = Array.isArray(res?.models) ? res.models : [];
      modelsCache.set(harness, models);
      return models;
    } catch {
      return [];
    }
  }

  function analysesForCard(cardId) {
    return (state.analyses || []).filter((a) => a.card === cardId);
  }

  function analysisForPair(cardId, sectionId) {
    return (state.analyses || []).find((a) => a.card === cardId && a.section === sectionId) || null;
  }

  function makeTagEl(iconName, text, tone) {
    return el('span', { className: `tag ${tone}` }, makeIcon(iconName, 14), el('span', { text }));
  }

  function snapshotFingerprint(snap) {
    return JSON.stringify([snap.rev, snap.board, snap.cards, snap.unplaced, snap.analyses || []]);
  }

  function cardTitleText(id) {
    const info = state.cards[id];
    if (!info) return id;
    if (info.missing) return `${id}.md`;
    return info.title || id;
  }

  function setOrderOpen(open) {
    dom.orderBtn.setAttribute('aria-expanded', String(open));
    dom.orderList.hidden = !open;
  }

  setOrderOpen(window.innerWidth >= 1100 && window.innerHeight > 680);
  dom.orderBtn.onclick = () => setOrderOpen(dom.orderList.hidden);

  function closeModal() {
    if (dom.modal.open) dom.modal.close();
    dom.modal.classList.remove('analysis-dialog');
    state.conflictOpen = false;
    state.openAnalysisModal = null;
  }

  function openModal(contentNodes, focusSelector = null, { wide = false } = {}) {
    hideTip();
    state.openAnalysisModal = null;
    dom.modal.classList.toggle('analysis-dialog', !!wide);
    dom.modalBody.replaceChildren(...(Array.isArray(contentNodes) ? contentNodes : [contentNodes]));
    if (!dom.modal.open) dom.modal.showModal();
    dom.modal.scrollTop = 0;
    const target = focusSelector ? dom.modalBody.querySelector(focusSelector) : dom.modalClose;
    (target || dom.modalClose).focus({ preventScroll: true });
  }

  dom.modalClose.onclick = () => closeModal();
  dom.modal.addEventListener('click', (e) => {
    if (e.target.closest('[data-cancel]')) {
      closeModal();
      return;
    }
    if (e.target === dom.modal) {
      const r = dom.modal.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) closeModal();
    }
  });
  dom.modal.addEventListener('close', () => {
    dom.modal.classList.remove('analysis-dialog');
    state.conflictOpen = false;
    state.openAnalysisModal = null;
  });

  function modalHeader(title, eyebrow = '') {
    const nodes = [];
    if (eyebrow) nodes.push(el('div', { className: 'eyebrow', text: eyebrow }));
    nodes.push(el('h2', { id: 'board-modal-heading', text: title }));
    return nodes;
  }

  function modalOption(iconName, label, onClick, selected = false, extraClass = '') {
    const btn = el(
      'button',
      {
        type: 'button',
        className: `option${selected ? ' selected' : ''}${extraClass ? ' ' + extraClass : ''}`,
        onclick: onClick,
      },
      makeIcon(iconName),
      el('span', { text: label }),
      selected ? makeIcon('check') : null,
    );
    return btn;
  }

  function hideContextMenu({ restoreFocus = false } = {}) {
    if (!dom.ctxMenu || dom.ctxMenu.hidden) return;
    dom.ctxMenu.hidden = true;
    dom.ctxMenu.replaceChildren();
    if (dom.menuScrim) dom.menuScrim.hidden = true;
    const prev = state.menuReturnFocus;
    state.menuReturnFocus = null;
    if (restoreFocus && prev && document.contains(prev)) {
      prev.focus({ preventScroll: true });
    }
  }

  function showContextMenu(clientX, clientY, items) {
    if (!dom.ctxMenu || !items?.length) return;
    hideTip();
    hideSelectionAsk();
    state.menuReturnFocus = document.activeElement;
    const frag = document.createDocumentFragment();
    for (const item of items) {
      if (item.heading) {
        frag.appendChild(el('div', { className: 'menu-heading', text: item.heading }));
        continue;
      }
      const btn = el(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          onclick: () => {
            hideContextMenu();
            item.onSelect?.();
          },
        },
        item.icon ? makeIcon(item.icon, 15) : null,
        el('span', { text: item.label }),
      );
      frag.appendChild(btn);
    }
    dom.ctxMenu.replaceChildren(frag);
    dom.ctxMenu.hidden = false;
    if (dom.menuScrim) dom.menuScrim.hidden = false;

    const w = dom.ctxMenu.offsetWidth || 190;
    const h = dom.ctxMenu.offsetHeight || 96;
    const left = Math.max(8, Math.min(Math.round(clientX), window.innerWidth - w - 8));
    const top = Math.max(8, Math.min(Math.round(clientY), window.innerHeight - h - 8));
    dom.ctxMenu.style.left = `${left}px`;
    dom.ctxMenu.style.top = `${top}px`;

    dom.ctxMenu.querySelector('button[role="menuitem"]')?.focus({ preventScroll: true });
  }

  dom.menuScrim?.addEventListener('pointerdown', () => hideContextMenu());
  dom.ctxMenu?.addEventListener('keydown', (e) => {
    const btns = [...dom.ctxMenu.querySelectorAll('button[role="menuitem"]')];
    if (!btns.length) return;
    const idx = btns.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      hideContextMenu({ restoreFocus: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      btns[(idx + 1 + btns.length) % btns.length].focus({ preventScroll: true });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(idx - 1 + btns.length) % btns.length].focus({ preventScroll: true });
    }
  });

  function hideSelectionAsk() {
    state.pendingSelectionExcerpt = null;
    if (dom.selectionAsk) dom.selectionAsk.hidden = true;
  }

  function showCanvasActionMenu(clientX, clientY) {
    const planeRect = dom.plane.getBoundingClientRect();
    const worldPos = screenToWorld(state.view, clientX, clientY, planeRect);
    showContextMenu(clientX, clientY, [
      {
        icon: 'plus',
        label: 'Карточка',
        onSelect: () => showCreateCardDialog(worldPos),
      },
      {
        icon: 'spark',
        label: 'Диалог',
        onSelect: () => boardChat?.openAtPoint(worldPos),
      },
    ]);
  }

  function applyModeUI(nextMode) {
    hideTip();
    hideContextMenu();
    hideSelectionAsk();
    state.mode = nextMode;
    const isBoard = nextMode === 'board';
    const isRead = nextMode === 'read';
    const isCardEdit = nextMode === 'card-edit';
    const isBoardSpace = isBoard || isRead;

    document.body.classList.toggle('board-view', isBoardSpace);
    document.body.classList.toggle('board-card-edit', isCardEdit);

    dom.desk.hidden = !isBoard;
    dom.reader.hidden = !isRead;
    dom.modes.hidden = !isBoardSpace;
    dom.boardName.hidden = !isBoardSpace;
    dom.newCardBtn.hidden = !isBoard;
    dom.buildBtn.hidden = !isBoardSpace;
    dom.backBtn.hidden = !isCardEdit;

    dom.canvasBtn.setAttribute('aria-pressed', String(isBoard));
    dom.readBtn.setAttribute('aria-pressed', String(isRead));

    if (isBoardSpace && state.path) {
      dom.boardName.textContent = boardDisplayName(state.path);
      document.title = `${boardDisplayName(state.path)} · Kupu`;
    }

    onModeChange(nextMode);
    boardChat?.onBoardModeChange?.(nextMode);
  }

  function paintTransform() {
    const { dx, dy, zoom } = state.view;
    dom.plane.scrollLeft = 0;
    dom.plane.scrollTop = 0;
    dom.world.style.transform = `translate(${dx}px, ${dy}px) scale(${zoom})`;
    dom.plane.style.backgroundSize = `${24 * zoom}px ${24 * zoom}px`;
    dom.plane.style.backgroundPosition = `${dx}px ${dy}px`;
    dom.zoomPct.textContent = `${Math.round(zoom * 100)}%`;
    dom.zoomIn.disabled = zoom >= 1.8;
    dom.zoomOut.disabled = zoom <= 0.2;
    boardChat?.onBoardTransform?.();
  }

  function measureCards() {
    state.sizes.clear();
    for (const cardEl of dom.cards.querySelectorAll('.card[data-id]')) {
      const id = cardEl.dataset.id;
      if (cardEl.offsetWidth > 0 && cardEl.offsetHeight > 0) {
        state.sizes.set(id, { w: cardEl.offsetWidth, h: cardEl.offsetHeight });
      }
    }
  }

  function getRect(id) {
    const meta = state.board?.cards?.[id];
    if (!meta) return null;
    return cardRect(id, meta, state.sizes);
  }

  function renderWires() {
    if (state.mode !== 'board' || !state.board) return;
    const svg = dom.wires;
    svg.replaceChildren();

    const defs = document.createElementNS(SVG_NS, 'defs');
    const marker = document.createElementNS(SVG_NS, 'marker');
    marker.setAttribute('id', 'board-arrow');
    marker.setAttribute('markerWidth', '8');
    marker.setAttribute('markerHeight', '8');
    marker.setAttribute('refX', '6');
    marker.setAttribute('refY', '4');
    marker.setAttribute('orient', 'auto');
    const arrowPath = document.createElementNS(SVG_NS, 'path');
    arrowPath.setAttribute('d', 'M2 1 6 4 2 7');
    arrowPath.setAttribute('stroke', 'var(--purple)');
    arrowPath.setAttribute('fill', 'none');
    arrowPath.setAttribute('stroke-width', '1.35');
    arrowPath.setAttribute('stroke-linejoin', 'round');
    marker.appendChild(arrowPath);
    defs.appendChild(marker);
    svg.appendChild(defs);

    // Weak relation links first.
    for (const link of state.board.links || []) {
      const a = getRect(link.from);
      const b = getRect(link.to);
      if (!a || !b) continue;
      const d = linkEdgePath(a, b);
      if (!d) continue;
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('class', 'tether');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }

    // Dominant spine chain arrows on top (halo + crisp purple spine).
    const spine = state.board.spine || [];
    for (let i = 1; i < spine.length; i++) {
      const a = getRect(spine[i - 1]);
      const b = getRect(spine[i]);
      if (!a || !b) continue;
      const seg = spineEdgePath(a, b);
      if (!seg) continue;
      const halo = document.createElementNS(SVG_NS, 'path');
      halo.setAttribute('class', 'thread-halo');
      halo.setAttribute('d', seg.d);
      svg.appendChild(halo);

      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('class', 'thread');
      p.setAttribute('d', seg.d);
      p.setAttribute('marker-end', 'url(#board-arrow)');
      svg.appendChild(p);

      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', String(seg.startX));
      dot.setAttribute('cy', String(seg.startY));
      dot.setAttribute('r', '4');
      dot.setAttribute('fill', 'var(--purple)');
      svg.appendChild(dot);
    }

    // Live link wire while dragging from a card's link port.
    if (state.drag?.type === 'link' && state.drag.moved) {
      const src = getRect(state.drag.id);
      const tgt = state.drag.targetId ? getRect(state.drag.targetId) : { x: state.drag.wx, y: state.drag.wy };
      const d = liveLinkPath(src, tgt);
      if (d) {
        const live = document.createElementNS(SVG_NS, 'path');
        live.setAttribute('class', 'tether live' + (state.drag.targetId ? ' ok' : ''));
        live.setAttribute('d', d);
        svg.appendChild(live);
      }
    }
  }

  function hideTip() {
    clearTimeout(state.tipTimer);
    state.tipTimer = null;
    state.tipCardId = null;
    if (dom.tip) dom.tip.hidden = true;
    dom.cards.querySelectorAll('[aria-describedby="board-tip"]').forEach((b) => b.removeAttribute('aria-describedby'));
  }

  function renderTipBody(cardId) {
    const list = analysesForCard(cardId);
    const summary = summarizeCardAnalyses(list, state.board?.spine || []);
    if (!summary) return false;
    const items = summary.items;
    const nodes = [];

    if (items.length === 1) {
      const a = items[0];
      const badge = analysisBadge(a);
      const headBadges = [makeTagEl(badge.icon, badge.label, badge.tone)];
      if (a.state === 'done' && a.read === 'partial') {
        headBadges.push(makeTagEl('partial', 'Прочитано не полностью', 'partial'));
      }
      if (a.stale && a.state !== 'running' && a.state !== 'queued') {
        headBadges.push(makeTagEl('time', 'Устарело', 'stale'));
      }
      nodes.push(el('div', { className: 'tip-head' }, el('span', { className: 'tip-section', text: cardTitleText(a.section) }), ...headBadges));

      if (a.state === 'done') {
        const pair = el('div', { className: 'pair' });
        if (a.what) pair.append(el('span', { className: 'label', text: 'Что это' }), el('div', { text: a.what }));
        if (a.effect) pair.append(el('span', { className: 'label', text: 'Как влияет' }), el('div', { text: a.effect }));
        if (pair.childNodes.length) nodes.push(pair);
        if (a.error) {
          nodes.push(el('div', { className: 'tip-text', text: humanizeAnalysisError(a.error).short }));
        }
      } else if (a.state === 'queued') {
        nodes.push(el('div', { className: 'tip-text', text: 'Разбор в очереди и скоро начнётся.' }));
      } else if (a.state === 'running') {
        nodes.push(el('div', { className: 'tip-text', text: 'Агент читает источник и сравнивает с разделом.' }));
      } else if (a.state === 'failed') {
        nodes.push(el('div', { className: 'tip-text', text: humanizeAnalysisError(a.error || a.fetch_error).short }));
      }
      nodes.push(el('div', { className: 'tip-foot', text: 'Открыть разбор ↵' }));
    } else {
      const rows = el('div', { className: 'tip-rows' });
      const shown = items.slice(0, 3);
      for (const a of shown) {
        const badge = analysisBadge(a);
        const rowHead = el(
          'div',
          { className: 'tip-head' },
          el('span', { className: 'tip-section', text: cardTitleText(a.section) }),
          makeTagEl(badge.icon, badge.label, badge.tone),
          a.state === 'done' && a.read === 'partial' ? makeTagEl('partial', 'Не полностью', 'partial') : null,
          a.stale && a.state !== 'running' && a.state !== 'queued' ? makeTagEl('time', 'Устарело', 'stale') : null,
        );
        const lineText =
          a.state === 'done'
            ? [a.what, a.effect].filter(Boolean).join(' — ')
            : a.state === 'queued'
              ? 'В очереди'
              : a.state === 'running'
                ? 'Агент читает'
                : humanizeAnalysisError(a.error || a.fetch_error).short;
        rows.appendChild(
          el('div', { className: 'tip-row' }, rowHead, lineText ? el('div', { className: 'tip-text', text: lineText }) : null),
        );
      }
      nodes.push(rows);
      if (items.length > 3) {
        nodes.push(el('div', { className: 'tip-more', text: `И ещё разделов: ${items.length - 3}` }));
      }
      nodes.push(el('div', { className: 'tip-foot', text: 'Открыть разбор ↵' }));
    }

    dom.tip.replaceChildren(...nodes);
    return true;
  }

  function positionTip(cardId) {
    const cardEl = dom.cards.querySelector(`.card[data-id="${CSS.escape(cardId)}"]`);
    if (!cardEl) {
      hideTip();
      return;
    }
    const face = cardEl.querySelector('.face');
    const cRect = cardEl.getBoundingClientRect();
    const linkedSecIds = new Set([
      ...linkedSectionsForSource(state.board, cardId),
      ...analysesForCard(cardId).map((a) => a.section),
    ]);
    const secRects = [];
    for (const secId of linkedSecIds) {
      const sEl = dom.cards.querySelector(`.card[data-id="${CSS.escape(secId)}"]`);
      if (sEl) {
        const r = sEl.getBoundingClientRect();
        secRects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      }
    }
    dom.tip.hidden = false;
    const tipSize = { width: dom.tip.offsetWidth, height: dom.tip.offsetHeight };
    const pos = placeAnalysisTooltip(
      { left: cRect.left, top: cRect.top, right: cRect.right, bottom: cRect.bottom },
      secRects,
      tipSize,
      { width: window.innerWidth, height: window.innerHeight },
      10,
    );
    dom.tip.style.left = `${pos.left}px`;
    dom.tip.style.top = `${pos.top}px`;
    if (face) face.setAttribute('aria-describedby', 'board-tip');
  }

  function showTipNow(cardId) {
    if (state.mode !== 'board' || dom.modal.open || state.drag) return;
    if (!renderTipBody(cardId)) {
      hideTip();
      return;
    }
    state.tipCardId = cardId;
    positionTip(cardId);
  }

  function scheduleTip(cardId) {
    clearTimeout(state.tipTimer);
    state.tipTimer = null;
    const meta = state.board?.cards?.[cardId];
    const info = state.cards[cardId];
    if (!meta || meta.kind !== 'source' || info?.missing || info?.error) return;
    if (!analysesForCard(cardId).length || dom.modal.open || state.drag) return;
    state.tipTimer = setTimeout(() => {
      state.tipTimer = null;
      if (state.hoveredId !== cardId || state.mode !== 'board' || dom.modal.open || state.drag) return;
      showTipNow(cardId);
    }, 210);
  }

  function highlight(id, withTip = false) {
    if (state.hoveredId === id) {
      if (withTip && !state.tipCardId && !state.tipTimer) scheduleTip(id);
      return;
    }
    unhighlight();
    state.hoveredId = id;
    dom.cards.querySelector(`.card[data-id="${CSS.escape(id)}"]`)?.classList.add('hot');
    dom.orderList.querySelector(`.entry[data-id="${CSS.escape(id)}"]`)?.classList.add('hot');
    if (withTip) scheduleTip(id);
  }

  function unhighlight() {
    state.hoveredId = null;
    hideTip();
    dom.cards.querySelectorAll('.card.hot').forEach((n) => n.classList.remove('hot'));
    dom.orderList.querySelectorAll('.entry.hot').forEach((n) => n.classList.remove('hot'));
  }

  function revealCard(id, ensureReadable = false) {
    const rect = getRect(id);
    if (!rect) return;
    const viewport = { width: dom.plane.clientWidth, height: dom.plane.clientHeight };
    const orderOpen = !dom.orderList.hidden;
    const next = revealRect(state.view, rect, viewport, {
      ensureReadable,
      orderOpen,
      orderWidth: dom.order.offsetWidth,
      orderHeight: dom.order.offsetHeight,
    });
    state.view = { dx: next.dx, dy: next.dy, zoom: next.zoom };
    if (next.collapseOrder) setOrderOpen(false);
    paintTransform();
  }

  function focusCard(id) {
    revealCard(id, false);
    const face = dom.cards.querySelector(`.card[data-id="${CSS.escape(id)}"] .face`);
    face?.focus({ preventScroll: true });
  }

  function fitBoard(initial = false) {
    if (!state.board || state.mode !== 'board') return;
    const rects = allCardRects(state.board, state.sizes);
    if (!rects.length) return;
    const viewport = { width: dom.plane.clientWidth, height: dom.plane.clientHeight };
    const fitted = computeFitView(rects, viewport, {
      initial,
      firstId: state.board.spine[0] || rects[0].id,
      orderWidth: 268,
    });
    state.view = { dx: fitted.dx, dy: fitted.dy, zoom: fitted.zoom };
    if (fitted.collapseOrder) setOrderOpen(false);
    paintTransform();
  }

  function zoomTo(nextZoom, cx = dom.plane.clientWidth / 2, cy = dom.plane.clientHeight / 2) {
    hideTip();
    state.view = zoomAround(state.view, nextZoom, cx, cy);
    paintTransform();
  }

  function suppressClick(e) {
    return e.detail > 0 && performance.now() < state.ignoreClickUntil;
  }

  function renderUnplacedBadge() {
    const count = state.unplaced.length;
    dom.unplacedBtn.hidden = count === 0;
    if (count > 0) {
      dom.unplacedBtn.replaceChildren(
        makeIcon('inbox', 15),
        el('span', { text: `Не на доске · ${count}` }),
      );
    }
  }

  function renderBoard({ preserveFocus = true } = {}) {
    if (!state.board) return;
    const modalOpen = dom.modal.open;
    const prevFocus = preserveFocus && !modalOpen ? document.activeElement : null;
    const prevFocusType = prevFocus?.classList.contains('entry')
      ? 'entry'
      : prevFocus?.classList.contains('face')
        ? 'face'
        : prevFocus?.classList.contains('more')
          ? 'more'
          : prevFocus?.classList.contains('link-port')
            ? 'link-port'
            : null;
    const prevFocusId = prevFocus?.dataset?.id || prevFocus?.closest?.('[data-id]')?.dataset?.id || null;
    const prevTipCardId = !dom.tip.hidden ? state.tipCardId : null;

    dom.boardName.textContent = boardDisplayName(state.path);
    const ids = Object.keys(state.board.cards || {});
    const isEmpty = ids.length === 0;

    dom.empty.hidden = !isEmpty;
    dom.plane.hidden = isEmpty;
    dom.order.hidden = isEmpty;
    dom.zoomBox.hidden = isEmpty;
    dom.legend.hidden = isEmpty;
    dom.buildBtn.disabled = state.board.spine.length === 0;
    dom.readBtn.disabled = state.board.spine.length === 0;
    renderUnplacedBadge();

    if (isEmpty) {
      dom.cards.replaceChildren();
      dom.orderList.replaceChildren();
      dom.wires.replaceChildren();
      const actionRow = el(
        'div',
        { className: 'empty-actions' },
        el(
          'button',
          { type: 'button', className: 'primary', id: 'board-first-card', onclick: () => showCreateCardDialog() },
          makeIcon('plus'),
          el('span', { text: 'Создать карточку' }),
        ),
        state.unplaced.length > 0
          ? el(
              'button',
              { type: 'button', onclick: () => showUnplacedDialog() },
              makeIcon('inbox'),
              el('span', { text: `Положить файлы на доску (${state.unplaced.length})` }),
            )
          : null,
      );
      dom.empty.replaceChildren(
        makeIcon('board', 42),
        el('h1', { text: 'Пустая доска' }),
        el('p', { text: 'Начните с раздела или соберите материалы для будущего текста.' }),
        actionRow,
      );
      return;
    }

    // Render spine order list.
    const listFrag = document.createDocumentFragment();
    if (!state.board.spine.length) {
      listFrag.appendChild(el('div', { className: 'label order-empty', text: 'Пока нет разделов в документе' }));
    } else {
      state.board.spine.forEach((id, i) => {
        const fullTitle = cardTitleText(id);
        const entry = el(
          'button',
          {
            type: 'button',
            className: 'entry',
            dataset: { id },
            title: `${fullTitle} — перетащить или Alt + ↑ / ↓`,
            'aria-keyshortcuts': 'Alt+ArrowUp Alt+ArrowDown',
          },
          makeIcon('grip', 15),
          el('b', { text: padIndex(i) }),
          el('span', { text: fullTitle, title: fullTitle }),
        );
        entry.onpointerenter = (e) => {
          if (!state.drag && e.pointerType !== 'touch') highlight(id);
        };
        entry.onpointerleave = () => {
          if (!state.drag) unhighlight();
        };
        entry.onfocus = () => {
          if (entry.matches(':focus-visible')) highlight(id);
        };
        entry.onblur = () => unhighlight();
        entry.onpointerdown = (e) => startDrag(e, 'order', id);
        entry.onclick = (e) => {
          if (suppressClick(e)) return;
          if (window.innerWidth < 900) setOrderOpen(false);
          revealCard(id, true);
          dom.cards.querySelector(`.card[data-id="${CSS.escape(id)}"] .face`)?.focus({ preventScroll: true });
          highlight(id);
        };
        entry.onkeydown = (e) => {
          if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
          e.preventDefault();
          const curIdx = state.board.spine.indexOf(id);
          const nextIdx = curIdx + (e.key === 'ArrowUp' ? -1 : 1);
          if (nextIdx >= 0 && nextIdx < state.board.spine.length) {
            commitReorder(id, nextIdx);
          }
        };
        listFrag.appendChild(entry);
      });
    }
    dom.orderList.replaceChildren(listFrag);

    // Render cards on the canvas.
    const cardsFrag = document.createDocumentFragment();
    for (const id of ids) {
      const meta = state.board.cards[id];
      const info = state.cards[id] || { title: id, preview: '', missing: false, error: null };
      const spineIdx = state.board.spine.indexOf(id);
      const kindInfo = KIND_META[meta.kind] || KIND_META.note;
      const title = cardTitleText(id);

      const classes = ['card', meta.kind];
      if (spineIdx >= 0) classes.push('in');
      if (info.missing) classes.push('missing');
      if (info.error) classes.push('has-error');
      if (state.bornIds.has(id)) classes.push('born');
      if (state.refIds.has(id)) classes.push('ref');

      const analysisSummary =
        meta.kind === 'source' && !info.missing && !info.error
          ? summarizeCardAnalyses(analysesForCard(id), state.board.spine)
          : null;
      if (analysisSummary) {
        const tone = analysisSummary.badge.tone;
        if (['agree', 'plus', 'oppose', 'failed', 'reading'].includes(tone)) {
          classes.push('st-' + tone);
        } else if (analysisSummary.modifiers.some((m) => m.tone === 'stale')) {
          classes.push('st-stale');
        }
      }

      const cardEl = el('div', {
        className: classes.join(' '),
        dataset: { id, kind: meta.kind },
      });
      cardEl.style.left = `${meta.x}px`;
      cardEl.style.top = `${meta.y}px`;

      const typeEl = el('span', { className: 'type' });
      if (spineIdx >= 0) {
        typeEl.appendChild(el('span', { className: 'number', text: padIndex(spineIdx) }));
      } else {
        typeEl.appendChild(makeIcon(kindInfo.icon, 15));
      }
      typeEl.appendChild(document.createTextNode(kindInfo.label));

      const faceChildren = [typeEl, el('strong', { text: title })];

      if (info.error) {
        faceChildren.push(el('span', { className: 'excerpt card-error-msg', text: info.error }));
      } else if (!info.missing && info.preview) {
        faceChildren.push(el('span', { className: 'excerpt', text: info.preview }));
      }

      if (meta.url && !validateHttpUrl(meta.url)) {
        let hostText = meta.url;
        try {
          const parsed = new URL(meta.url);
          hostText = parsed.hostname + (parsed.pathname !== '/' ? parsed.pathname : '');
        } catch {}
        faceChildren.push(el('span', { className: 'card-url', text: hostText }));
      }

      if (info.missing) {
        faceChildren.push(makeTagEl('error', 'Нет файла', 'missing'));
      } else if (info.error) {
        faceChildren.push(makeTagEl('error', 'Ошибка файла', 'failed'));
      } else if (meta.kind === 'section' && spineIdx < 0) {
        faceChildren.push(makeTagEl('outside', 'Не в документе', 'outside'));
      } else if (analysisSummary) {
        const b = analysisSummary.badge;
        const primaryText = analysisSummary.count > 1 ? `${b.label} · ${analysisSummary.count}` : b.label;
        const tagsWrap = el('div', { className: 'tags' }, makeTagEl(b.icon, primaryText, b.tone));
        for (const mod of analysisSummary.modifiers) {
          tagsWrap.appendChild(makeTagEl(mod.icon, mod.label, mod.tone));
        }
        faceChildren.push(tagsWrap);
      }

      const hasAnalysis = meta.kind === 'source' && !info.missing && !info.error && analysesForCard(id).length > 0;
      const faceBtn = el(
        'button',
        {
          type: 'button',
          className: 'face',
          'aria-haspopup': info.missing || info.error || hasAnalysis ? 'dialog' : 'false',
        },
        ...faceChildren,
      );
      faceBtn.onpointerenter = (e) => {
        if (!state.drag && e.pointerType !== 'touch') highlight(id, true);
      };
      faceBtn.onpointerleave = () => {
        if (!state.drag) unhighlight();
      };
      faceBtn.onfocus = () => {
        if (faceBtn.matches(':focus-visible')) {
          revealCard(id, false);
          highlight(id, true);
        }
      };
      faceBtn.onblur = () => unhighlight();
      faceBtn.onpointerdown = (e) => startDrag(e, 'move', id);
      faceBtn.onclick = (e) => {
        if (suppressClick(e)) return;
        if (hasAnalysis) {
          showAnalysisModal(id);
          return;
        }
        handleOpenCard(id);
      };
      faceBtn.onkeydown = (e) => {
        if (!e.altKey || !e.key.startsWith('Arrow')) return;
        e.preventDefault();
        const dxStep = e.key === 'ArrowLeft' ? -20 : e.key === 'ArrowRight' ? 20 : 0;
        const dyStep = e.key === 'ArrowUp' ? -20 : e.key === 'ArrowDown' ? 20 : 0;
        if (!dxStep && !dyStep) return;
        nudgeCard(id, dxStep, dyStep);
      };

      const askBtn = !info.missing && !info.error
        ? el(
            'button',
            {
              type: 'button',
              className: 'card-ask-btn',
              title: 'Спросить агента об этой карточке',
              'aria-label': `Спросить агента о карточке «${title}»`,
              onclick: (e) => {
                e.stopPropagation();
                boardChat?.openForCard(id);
              },
            },
            makeIcon('spark', 13),
            el('span', { text: 'Спросить' }),
          )
        : null;
      if (askBtn) {
        askBtn.onfocus = () => {
          if (askBtn.matches(':focus-visible')) revealCard(id, false);
        };
      }

      const moreBtn = el(
        'button',
        {
          type: 'button',
          className: 'more',
          'aria-label': `Действия с карточкой «${title}»`,
          onclick: (e) => {
            e.stopPropagation();
            showCardMenu(id);
          },
        },
        makeIcon('more', 19),
      );
      moreBtn.onfocus = () => {
        if (moreBtn.matches(':focus-visible')) revealCard(id, false);
      };

      const portBtn = el('button', {
        type: 'button',
        className: 'link-port',
        title: 'Потяните к другой карточке, чтобы связать',
        'aria-label': `Связать карточку «${title}» с другой карточкой`,
      });
      portBtn.onpointerdown = (e) => {
        e.stopPropagation();
        startLinkDrag(e, id);
      };
      portBtn.onclick = (e) => {
        e.stopPropagation();
        if (suppressClick(e)) return;
        showLinksDialog(id);
      };
      portBtn.onfocus = () => {
        if (portBtn.matches(':focus-visible')) revealCard(id, false);
      };

      if (askBtn) cardEl.append(faceBtn, askBtn, moreBtn, portBtn);
      else cardEl.append(faceBtn, moreBtn, portBtn);
      cardsFrag.appendChild(cardEl);
    }
    dom.cards.replaceChildren(cardsFrag);

    measureCards();
    paintTransform();
    renderWires();

    if (state.hoveredId && state.board.cards[state.hoveredId]) {
      const h = state.hoveredId;
      dom.cards.querySelector(`.card[data-id="${CSS.escape(h)}"]`)?.classList.add('hot');
      dom.orderList.querySelector(`.entry[data-id="${CSS.escape(h)}"]`)?.classList.add('hot');
    }

    if (prevFocusType && prevFocusId && state.board.cards[prevFocusId]) {
      const sel = prevFocusType === 'entry'
        ? `#order-list .entry[data-id="${CSS.escape(prevFocusId)}"]`
        : `#cards .card[data-id="${CSS.escape(prevFocusId)}"] .${prevFocusType}`;
      document.querySelector(sel)?.focus({ preventScroll: true });
    }

    if (prevTipCardId && state.board.cards[prevTipCardId] && !dom.modal.open && !state.drag) {
      showTipNow(prevTipCardId);
    } else if (prevTipCardId) {
      hideTip();
    }
  }

  // ---------------------------------------------------------------------------
  // Serialized board mutations & 409 handling
  // ---------------------------------------------------------------------------

  async function fetchSnapshot(boardPath = state.path) {
    return api.get('/api/board?path=' + encodeURIComponent(boardPath));
  }

  function applySnapshot(snap) {
    state.rev = String(snap.rev);
    state.board = snap.board;
    state.cards = snap.cards || {};
    state.unplaced = snap.unplaced || [];
    state.analyses = Array.isArray(snap.analyses) ? snap.analyses : [];
    state.fingerprint = snapshotFingerprint(snap);
  }

  async function startAnalysis(cardId, sectionId, { force = false, silent = false } = {}) {
    if (!state.path) return false;
    const targetPath = state.path;
    const harness = getAnalysisHarness();
    const model = getAnalysisModel(harness);
    const body = buildAnalyzeRequest({
      path: targetPath,
      card: cardId,
      section: sectionId,
      harness,
      model,
      force,
    });
    try {
      await api.post('/api/board/analyze', body);
      if (state.path !== targetPath) return true;
      if (!state.drag && !saveQueue.busy) {
        try {
          const fresh = await fetchSnapshot(targetPath);
          if (state.path === targetPath && !state.drag) {
            applySnapshot(fresh);
            if (state.mode === 'board') renderBoard({ preserveFocus: true });
            refreshOpenAnalysisModal();
          }
        } catch {}
      }
      return true;
    } catch (e) {
      if (!silent) toast(humanizeAnalysisError(e.message).short, true);
      return false;
    }
  }

  function triggerAnalyses(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return;
    for (const pair of pairs) {
      startAnalysis(pair.card, pair.section, { force: false, silent: true });
    }
  }

  function showBoardConflictDialog(actionLabel, retryFn) {
    state.conflictOpen = true;
    const buttons = el(
      'div',
      { className: 'row' },
      el('button', { type: 'button', 'data-cancel': true, text: 'Оставить версию с диска' }),
      retryFn
        ? el('button', {
            type: 'button',
            className: 'primary',
            text: 'Повторить действие',
            onclick: () => {
              closeModal();
              retryFn();
            },
          })
        : null,
    );
    openModal([
      ...modalHeader('Доска изменилась на диске', 'Конфликт board.json'),
      el('p', {
        className: 'notice',
        text: `Файл board.json изменился, пока выполнялось действие «${actionLabel}». Доска перечитана с диска.`,
      }),
      el('p', {
        text: retryFn
          ? 'Вы можете повторить своё действие поверх обновлённой доски или оставить версию с диска.'
          : 'Проверьте актуальное состояние доски и при необходимости повторите действие вручную.',
      }),
      buttons,
    ]);
  }

  function mutateBoard(actionLabel, transformFn, opts = {}) {
    const { onSuccess, analysisTrigger = null, analysisCardId = null, isRetry = false } = opts;
    flushPendingNudge();
    const targetPath = state.path;
    return saveQueue.enqueue(async () => {
      if (!state.board || state.path !== targetPath) return false;
      const prevBoard = state.board;
      const candidate = transformFn(state.board);
      if (!candidate || candidate === state.board) return true;
      const expectRev = String(state.rev);
      try {
        const res = await api.post('/api/board', {
          path: targetPath,
          board: candidate,
          expect_rev: expectRev,
        });
        if (state.path !== targetPath) return false;
        state.board = candidate;
        state.rev = String(res.rev);
        state.fingerprint = snapshotFingerprint({
          rev: state.rev,
          board: state.board,
          cards: state.cards,
          unplaced: state.unplaced,
          analyses: state.analyses,
        });
        renderBoard();
        if (onSuccess) onSuccess();
        if (analysisTrigger && !isRetry) {
          const pairs = analysisPairsToTrigger(prevBoard, candidate, analysisTrigger, {
            cardId: analysisCardId,
            isRetry: false,
          });
          triggerAnalyses(pairs);
        }
        return true;
      } catch (e) {
        if (e.status === 409) {
          try {
            const fresh = await fetchSnapshot(targetPath);
            if (state.path !== targetPath) return false;
            applySnapshot(fresh);
            renderBoard();
            showBoardConflictDialog(actionLabel, () =>
              mutateBoard(actionLabel, transformFn, { ...opts, isRetry: true }),
            );
          } catch (readErr) {
            toast(readErr.message, true);
          }
          return false;
        }
        toast(e.message, true);
        // Re-sync local view with disk on error.
        try {
          const fresh = await fetchSnapshot(targetPath);
          if (state.path === targetPath) {
            applySnapshot(fresh);
            renderBoard();
          }
        } catch {}
        return false;
      }
    });
  }

  function flushPendingNudge() {
    if (!state.nudgeTimer) return;
    clearTimeout(state.nudgeTimer);
    state.nudgeTimer = null;
    const nudge = state.pendingNudge;
    state.pendingNudge = null;
    if (!nudge) return;
    mutateBoard('Перемещение карточки', (b) => moveCard(b, nudge.id, nudge.x, nudge.y));
  }

  function nudgeCard(id, dxStep, dyStep) {
    const meta = state.board?.cards?.[id];
    if (!meta) return;
    hideTip();
    state.lastLayoutUndo = null;
    const nextX = Math.round(meta.x + dxStep);
    const nextY = Math.round(meta.y + dyStep);
    meta.x = nextX;
    meta.y = nextY;
    const cardEl = dom.cards.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
    if (cardEl) {
      cardEl.style.left = `${nextX}px`;
      cardEl.style.top = `${nextY}px`;
    }
    renderWires();
    revealCard(id, false);
    state.pendingNudge = { id, x: nextX, y: nextY };
    clearTimeout(state.nudgeTimer);
    state.nudgeTimer = setTimeout(() => {
      state.nudgeTimer = null;
      const p = state.pendingNudge;
      state.pendingNudge = null;
      if (p) mutateBoard('Перемещение карточки', (b) => moveCard(b, p.id, p.x, p.y));
    }, 320);
  }

  function commitReorder(id, nextIdx) {
    const title = cardTitleText(id);
    const total = state.board.spine.length;
    mutateBoard(
      'Изменение порядка разделов',
      (b) => reorderSpine(b, id, nextIdx),
      {
        onSuccess: () => {
          const row = dom.orderList.querySelector(`.entry[data-id="${CSS.escape(id)}"]`);
          row?.focus({ preventScroll: true });
          highlight(id);
          toast(`${title} · ${nextIdx + 1} из ${total}`);
        },
      },
    );
  }

  // ---------------------------------------------------------------------------
  // Pointer gestures: pan, drag card, drag order row
  // ---------------------------------------------------------------------------

  function startDrag(e, type, id = null) {
    if (e.button !== 0 || !e.isPrimary) return;
    const meta = id ? state.board?.cards?.[id] : null;
    state.drag = {
      type,
      id,
      startX: e.clientX,
      startY: e.clientY,
      ox: meta ? meta.x : state.view.dx,
      oy: meta ? meta.y : state.view.dy,
      curX: meta ? meta.x : state.view.dx,
      curY: meta ? meta.y : state.view.dy,
      moved: false,
      targetIdx: id ? state.board.spine.indexOf(id) : 0,
      pid: e.pointerId,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
  }

  function startLinkDrag(e, fromId) {
    if (e.button !== 0 || !e.isPrimary) return;
    const w = screenToWorld(state.view, e.clientX, e.clientY, dom.plane.getBoundingClientRect());
    state.drag = {
      type: 'link',
      id: fromId,
      startX: e.clientX,
      startY: e.clientY,
      wx: w.x,
      wy: w.y,
      targetId: null,
      moved: false,
      pid: e.pointerId,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
  }

  function clearLinkTargetHighlight() {
    dom.cards.querySelectorAll('.card.link-target').forEach((n) => n.classList.remove('link-target'));
  }

  function cancelLinkDrag() {
    if (state.drag?.type !== 'link') return false;
    state.drag = null;
    state.ignoreClickUntil = performance.now() + 200;
    document.body.classList.remove('linking', 'grabbing');
    clearLinkTargetHighlight();
    renderWires();
    return true;
  }

  dom.plane.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.card')) {
      hideContextMenu();
      startDrag(e, 'pan');
    }
  });

  dom.plane.addEventListener('dblclick', (e) => {
    if (state.mode !== 'board' || e.target.closest('.card')) return;
    e.preventDefault();
    showCanvasActionMenu(e.clientX, e.clientY);
  });

  window.addEventListener('pointermove', (e) => {
    const d = state.drag;
    if (!d || d.pid !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    hideTip();

    if (d.type === 'link') {
      document.body.classList.add('linking');
      const w = screenToWorld(state.view, e.clientX, e.clientY, dom.plane.getBoundingClientRect());
      d.wx = w.x;
      d.wy = w.y;
      const hit = hitCard(allCardRects(state.board, state.sizes), w.x, w.y, d.id, 18);
      d.targetId = hit ? hit.id : null;
      clearLinkTargetHighlight();
      if (d.targetId) {
        dom.cards.querySelector(`.card[data-id="${CSS.escape(d.targetId)}"]`)?.classList.add('link-target');
      }
      renderWires();
      return;
    }

    document.body.classList.add('grabbing');

    if (d.type === 'pan') {
      state.view.dx = d.ox + dx;
      state.view.dy = d.oy + dy;
      paintTransform();
    } else if (d.type === 'move') {
      const cardEl = dom.cards.querySelector(`.card[data-id="${CSS.escape(d.id)}"]`);
      const meta = state.board?.cards?.[d.id];
      if (!cardEl || !meta) return;
      cardEl.classList.add('moving');
      d.curX = Math.round(d.ox + dx / state.view.zoom);
      d.curY = Math.round(d.oy + dy / state.view.zoom);
      meta.x = d.curX;
      meta.y = d.curY;
      cardEl.style.left = `${d.curX}px`;
      cardEl.style.top = `${d.curY}px`;
      renderWires();
      d.overChat = !!boardChat?.isPointOverChat?.(e.clientX, e.clientY);
      boardChat?.setDragOver?.(d.overChat);
    } else if (d.type === 'order') {
      const rows = [...dom.orderList.querySelectorAll('.entry')];
      if (!rows.length) return;
      rows.forEach((r) => {
        delete r.dataset.drop;
        r.classList.toggle('moving', r.dataset.id === d.id);
      });
      const firstTop = rows[0].getBoundingClientRect().top;
      const rowH = Math.max(1, rows[0].offsetHeight);
      const j = Math.max(0, Math.min(rows.length - 1, Math.floor((e.clientY - firstTop) / rowH)));
      d.targetIdx = j;
      const fromIdx = state.board.spine.indexOf(d.id);
      if (j !== fromIdx) rows[j].dataset.drop = j > fromIdx ? 'after' : 'before';
    }
  });

  function finishDrag(e) {
    const d = state.drag;
    if (!d || d.pid !== e.pointerId) return;
    state.drag = null;
    if (!d.moved) return;
    state.ignoreClickUntil = performance.now() + 200;
    document.body.classList.remove('grabbing', 'linking');
    clearLinkTargetHighlight();
    dom.cards.querySelectorAll('.moving').forEach((n) => n.classList.remove('moving'));
    dom.orderList.querySelectorAll('.moving').forEach((n) => n.classList.remove('moving'));
    dom.orderList.querySelectorAll('[data-drop]').forEach((n) => delete n.dataset.drop);

    if (d.type === 'link') {
      renderWires();
      if (e.type === 'pointerup' && d.targetId && d.targetId !== d.id) {
        const exists = (state.board?.links || []).some((l) => l.from === d.id && l.to === d.targetId);
        if (exists) {
          toast('Связь уже существует');
        } else {
          const fromTitle = cardTitleText(d.id);
          const toTitle = cardTitleText(d.targetId);
          mutateBoard('Добавление связи', (b) => addLink(b, d.id, d.targetId), {
            analysisTrigger: 'link',
            onSuccess: () => toast(`Связано: ${fromTitle} → ${toTitle}`),
          });
        }
      }
      return;
    }

    if (d.type === 'move') {
      boardChat?.setDragOver?.(false);
      const meta = state.board?.cards?.[d.id];
      if (e.type === 'pointerup' && d.overChat) {
        // Dropped onto board chat: add as context ref without changing card x/y.
        if (meta) {
          meta.x = d.ox;
          meta.y = d.oy;
        }
        const cardEl = dom.cards.querySelector(`.card[data-id="${CSS.escape(d.id)}"]`);
        if (cardEl) {
          cardEl.style.left = `${d.ox}px`;
          cardEl.style.top = `${d.oy}px`;
        }
        renderWires();
        boardChat?.handleCardDrop?.(d.id);
      } else if (e.type === 'pointercancel') {
        if (meta) {
          meta.x = d.ox;
          meta.y = d.oy;
        }
        renderBoard();
      } else if (d.curX !== d.ox || d.curY !== d.oy) {
        state.lastLayoutUndo = null;
        const finalX = d.curX;
        const finalY = d.curY;
        if (meta) {
          meta.x = d.ox;
          meta.y = d.oy;
        }
        mutateBoard('Перемещение карточки', (b) => moveCard(b, d.id, finalX, finalY));
      }
      unhighlight();
    } else if (d.type === 'order' && e.type === 'pointerup') {
      const fromIdx = state.board.spine.indexOf(d.id);
      if (d.targetIdx !== fromIdx) {
        commitReorder(d.id, d.targetIdx);
      }
    }
  }

  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);

  dom.plane.addEventListener(
    'wheel',
    (e) => {
      if (state.mode !== 'board') return;
      e.preventDefault();
      hideTip();
      const rect = dom.plane.getBoundingClientRect();
      state.view = applyWheel(state.view, {
        deltaX: e.deltaX,
        deltaY: e.deltaY,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        cx: e.clientX - rect.left,
        cy: e.clientY - rect.top,
      });
      paintTransform();
    },
    { passive: false },
  );

  dom.zoomOut.onclick = () => zoomTo(state.view.zoom - 0.1);
  dom.zoomIn.onclick = () => zoomTo(state.view.zoom + 0.1);
  dom.zoomPct.onclick = () => zoomTo(1);
  dom.zoomFit.onclick = () => fitBoard(false);

  function undoTidyLayout(capturedUndo = null) {
    const undo = capturedUndo || state.lastLayoutUndo;
    if (!undo || undo.path !== state.path || !state.board) return;
    if (state.lastLayoutUndo === undo) state.lastLayoutUndo = null;
    if (!canRestorePositions(state.board, undo.after)) {
      toast('Карточки уже двигали — прежние места не восстановлены');
      return;
    }
    mutateBoard(
      'Возврат прежних позиций',
      (b) => restoreCardPositions(b, undo.before),
      {
        onSuccess: () => {
          fitBoard(false);
          toast('Прежние места восстановлены');
        },
      },
    );
  }

  function tidyLayout() {
    if (!state.board || state.mode !== 'board') return;
    if (!Object.keys(state.board.cards || {}).length) return;
    measureCards();
    const sizesCopy = new Map(state.sizes);
    const before = cardPositionsSnapshot(state.board);
    const previewNext = tidyBoardLayout(state.board, sizesCopy);
    const afterPreview = cardPositionsSnapshot(previewNext);
    if (!positionsChanged(before, afterPreview)) {
      fitBoard(false);
      toast('Карточки уже разложены по порядку');
      return;
    }
    const targetPath = state.path;
    mutateBoard(
      'Раскладка по порядку',
      (b) => tidyBoardLayout(b, sizesCopy),
      {
        onSuccess: () => {
          if (state.path !== targetPath) return;
          const undoSnap = {
            path: targetPath,
            before,
            after: cardPositionsSnapshot(state.board),
          };
          state.lastLayoutUndo = undoSnap;
          fitBoard(false);
          toast('Карточки разложены по порядку', {
            actionLabel: 'Вернуть',
            onAction: () => undoTidyLayout(undoSnap),
            duration: 9000,
          });
        },
      },
    );
  }

  dom.tidyBtn.onclick = () => tidyLayout();

  // ---------------------------------------------------------------------------
  // Opening cards, card menu, links, delete, unplaced, create
  // ---------------------------------------------------------------------------

  async function handleOpenCard(id, fromMode = 'board', { historyMode = 'push' } = {}) {
    const info = state.cards[id];
    if (!info) return false;
    if (info.missing) {
      showMissingDialog(id);
      return false;
    }
    if (info.error) {
      showCardErrorDialog(id, info.error);
      return false;
    }
    flushPendingNudge();
    closeModal();
    state.originMode = fromMode;
    state.activeCardId = id;
    if (fromMode === 'read') state.readerScroll = dom.reader.scrollTop;
    setButtonContent(dom.backBtn, 'back', fromMode === 'read' ? 'К тексту' : 'На доску');
    const docPath = cardDocPath(state.path, id);
    const opened = await openCardFile(docPath, {
      boardPath: state.path,
      cardId: id,
      title: cardTitleText(id),
    });
    if (opened) {
      applyModeUI('card-edit');
      syncHash(boardCardHash(state.path, id), historyMode);
    }
    return opened;
  }

  function showMissingDialog(id) {
    openModal([
      ...modalHeader('Нет файла карточки', 'Сборка остановлена'),
      el('p', { className: 'notice', text: `Не найден файл cards/${id}.md. Восстановите файл на диске или уберите карточку с доски.` }),
      el('p', { text: 'Собранный документ остался без изменений.' }),
      el(
        'div',
        { className: 'row' },
        el('button', {
          type: 'button',
          className: 'danger',
          text: 'Удалить с доски…',
          onclick: () => showDeleteCardDialog(id),
        }),
        el('button', {
          type: 'button',
          className: 'primary',
          text: 'Показать на доске',
          onclick: () => {
            closeModal();
            if (state.mode !== 'board') applyModeUI('board');
            renderBoard();
            focusCard(id);
          },
        }),
      ),
    ]);
  }

  function showCardErrorDialog(id, errorMsg) {
    openModal([
      ...modalHeader('Не удалось прочитать карточку', `cards/${id}.md`),
      el('p', { className: 'notice', text: errorMsg }),
      el('p', { text: 'Исправьте файл на диске или удалите карточку с доски.' }),
      el(
        'div',
        { className: 'row' },
        el('button', {
          type: 'button',
          className: 'danger',
          text: 'Удалить с доски…',
          onclick: () => showDeleteCardDialog(id),
        }),
        el('button', { type: 'button', className: 'primary', 'data-cancel': true, text: 'Закрыть' }),
      ),
    ]);
  }

  function showCardMenu(id) {
    const meta = state.board?.cards?.[id];
    const info = state.cards[id];
    if (!meta || !info) return;
    if (info.missing) {
      showMissingDialog(id);
      return;
    }
    const kindInfo = KIND_META[meta.kind] || KIND_META.note;
    const included = state.board.spine.includes(id);

    const nodes = [...modalHeader(cardTitleText(id), kindInfo.label)];
    if (info.error) {
      nodes.push(el('p', { className: 'notice', text: info.error }));
    } else {
      nodes.push(modalOption('edit', 'Открыть в редакторе', () => handleOpenCard(id, 'board')));
      nodes.push(
        modalOption('spark', 'Спросить агента', () => {
          closeModal();
          boardChat?.openForCard(id);
        }),
      );
    }

    if (meta.kind === 'source' && !info.error) {
      const cardAnalyses = analysesForCard(id);
      const linkedSecs = linkedSectionsForSource(state.board, id);
      if (cardAnalyses.length > 0) {
        nodes.push(modalOption('file', 'Открыть разбор', () => showAnalysisModal(id)));
      }
      if (linkedSecs.length > 0 && cardAnalyses.length < linkedSecs.length) {
        nodes.push(
          modalOption('busy', 'Разобрать', async () => {
            const existingSecs = new Set(cardAnalyses.map((a) => a.section));
            const toRun = linkedSecs.filter((s) => !existingSecs.has(s));
            const targets = toRun.length ? toRun : linkedSecs;
            for (const secId of targets) {
              await startAnalysis(id, secId, { force: false, silent: false });
            }
            showAnalysisModal(id, targets[0]);
          }),
        );
      }
    }

    if (meta.url && !validateHttpUrl(meta.url)) {
      nodes.push(
        modalOption('external', `Открыть ссылку (${meta.url})`, () => {
          window.open(meta.url, '_blank', 'noopener,noreferrer');
          closeModal();
        }),
      );
    }

    if (meta.kind === 'section') {
      nodes.push(
        modalOption(
          included ? 'minus' : 'plus',
          included ? 'Исключить из документа' : 'Добавить в конец документа',
          () => {
            closeModal();
            mutateBoard(
              included ? 'Исключение раздела из документа' : 'Добавление раздела в документ',
              (b) => (included ? excludeFromSpine(b, id) : includeInSpine(b, id)),
              {
                onSuccess: () => {
                  focusCard(id);
                  toast(included ? 'Раздел остался на доске' : 'Добавлено в конец документа');
                },
              },
            );
          },
        ),
      );
    }

    nodes.push(modalOption('link', 'Связи…', () => showLinksDialog(id)));
    nodes.push(modalOption('board', 'Свойства карточки…', () => showEditCardMetaDialog(id)));
    nodes.push(modalOption('trash', 'Удалить с доски…', () => showDeleteCardDialog(id), false, 'danger'));

    openModal(nodes);
  }

  function showLinksDialog(id) {
    const currentTargets = new Set(
      (state.board.links || []).filter((l) => l.from === id).map((l) => l.to),
    );
    const otherIds = Object.keys(state.board.cards || {}).filter((other) => other !== id);
    const sections = otherIds.filter((oid) => state.board.cards[oid].kind === 'section');
    const others = otherIds.filter((oid) => state.board.cards[oid].kind !== 'section');

    const form = el('form', { className: 'links-form' });
    const listWrap = el('div', { className: 'check-list' });

    function addGroup(label, ids) {
      if (!ids.length) return;
      listWrap.appendChild(el('div', { className: 'label', text: label }));
      for (const oid of ids) {
        const sIdx = state.board.spine.indexOf(oid);
        const prefix = sIdx >= 0 ? `${padIndex(sIdx)} · ` : '';
        const cb = el('input', { type: 'checkbox', value: oid });
        cb.checked = currentTargets.has(oid);
        listWrap.appendChild(
          el('label', { className: 'check-row' }, cb, el('span', { text: prefix + cardTitleText(oid) })),
        );
      }
    }

    addGroup('Разделы', sections);
    addGroup('Другие карточки', others);

    if (!otherIds.length) {
      listWrap.appendChild(el('p', { className: 'label', text: 'На доске пока нет других карточек.' }));
    }

    form.appendChild(listWrap);
    form.appendChild(
      el(
        'div',
        { className: 'row' },
        el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }),
        el('button', { type: 'submit', className: 'primary', text: 'Применить' }),
      ),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      const selected = [...form.querySelectorAll('input[type="checkbox"]:checked')].map((i) => i.value);
      closeModal();
      mutateBoard('Изменение связей', (b) => setCardLinks(b, id, selected), {
        analysisTrigger: 'link',
        onSuccess: () => focusCard(id),
      });
    };

    openModal([...modalHeader('Относится к', cardTitleText(id)), form]);
  }

  function showEditCardMetaDialog(id) {
    const meta = state.board?.cards?.[id];
    if (!meta) return;
    const kindSelect = el(
      'select',
      { id: 'card-meta-kind' },
      ...CARD_KINDS.map((k) => {
        const opt = el('option', { value: k, text: KIND_META[k].label });
        opt.selected = k === meta.kind;
        return opt;
      }),
    );
    const urlInput = el('input', {
      id: 'card-meta-url',
      type: 'url',
      placeholder: 'https://example.com',
      value: meta.url || '',
    });
    const urlWrap = el('label', {}, 'Ссылка (http:// или https://)', urlInput);
    const urlErr = el('div', { className: 'field-error', hidden: true });

    const syncUrlVis = () => {
      urlWrap.hidden = kindSelect.value !== 'source' && !urlInput.value.trim();
    };
    kindSelect.onchange = syncUrlVis;
    syncUrlVis();

    const form = el(
      'form',
      {},
      el('label', {}, 'Тип карточки', kindSelect),
      urlWrap,
      urlErr,
      el(
        'div',
        { className: 'row' },
        el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }),
        el('button', { type: 'submit', className: 'primary', text: 'Сохранить' }),
      ),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      const nextKind = kindSelect.value;
      const nextUrl = urlInput.value.trim();
      const err = validateHttpUrl(nextUrl);
      if (err) {
        urlErr.textContent = err;
        urlErr.hidden = false;
        urlInput.focus();
        return;
      }
      closeModal();
      mutateBoard(
        'Изменение свойств карточки',
        (b) => {
          let next = changeCardKind(b, id, nextKind);
          next = setCardUrl(next, id, nextUrl || null);
          return next;
        },
        {
          analysisTrigger: 'url',
          analysisCardId: id,
          onSuccess: () => focusCard(id),
        },
      );
    };

    openModal([...modalHeader('Свойства карточки', cardTitleText(id)), form], '#card-meta-kind');
  }

  function showDeleteCardDialog(id) {
    const title = cardTitleText(id);
    const confirmDelete = () => {
      closeModal();
      const targetPath = state.path;
      flushPendingNudge();
      saveQueue.enqueue(async () => {
        if (state.path !== targetPath) return;
        try {
          const url =
            '/api/board/card?path=' +
            encodeURIComponent(targetPath) +
            '&id=' +
            encodeURIComponent(id) +
            '&expect_rev=' +
            encodeURIComponent(String(state.rev));
          await api.del(url);
          const fresh = await fetchSnapshot(targetPath);
          if (state.path !== targetPath) return;
          applySnapshot(fresh);
          renderBoard();
          toast('Карточка удалена · файл перенесён в .trash/');
        } catch (e) {
          if (e.status === 409) {
            try {
              const fresh = await fetchSnapshot(targetPath);
              if (state.path === targetPath) {
                applySnapshot(fresh);
                renderBoard();
                const stillExists = !!state.board?.cards?.[id];
                showBoardConflictDialog(
                  `Удаление карточки «${title}»`,
                  stillExists ? () => confirmDelete() : null,
                );
              }
            } catch (re) {
              toast(re.message, true);
            }
          } else {
            toast(e.message, true);
          }
        }
      });
    };

    openModal([
      ...modalHeader('Удалить карточку с доски?', title),
      el('p', {
        className: 'notice',
        text: `Карточка будет убрана с доски, а файл cards/${id}.md переместится в папку .trash/ внутри доски.`,
      }),
      el(
        'div',
        { className: 'row' },
        el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }),
        el('button', {
          type: 'button',
          className: 'primary danger-btn',
          text: 'Удалить в .trash/',
          onclick: confirmDelete,
        }),
      ),
    ]);
  }

  function showCreateCardDialog(atPos = null) {
    if (!state.board) return;
    const kindSelect = el(
      'select',
      { id: 'new-card-kind' },
      ...CARD_KINDS.map((k) => el('option', { value: k, text: KIND_META[k].label })),
    );
    const titleInput = el('input', {
      id: 'new-card-title',
      autocomplete: 'off',
      required: true,
      maxlength: '120',
      placeholder: 'Название раздела или карточки',
    });
    const bodyInput = el('textarea', {
      id: 'new-card-body',
      placeholder: 'Необязательный текст в Markdown…',
    });
    const urlInput = el('input', {
      id: 'new-card-url',
      type: 'url',
      placeholder: 'https://example.com',
    });
    const urlWrap = el('label', { hidden: true }, 'Ссылка источника (http:// или https://)', urlInput);
    const urlErr = el('div', { className: 'field-error', hidden: true });

    const includeCb = el('input', { type: 'checkbox', id: 'new-card-include' });
    includeCb.checked = true;
    const includeWrap = el('label', { className: 'check-row' }, includeCb, el('span', { text: 'Включить в документ' }));

    const linkSelect = el(
      'select',
      { id: 'new-card-link' },
      el('option', { value: '', text: 'Без связи' }),
    );
    const allIds = Object.keys(state.board.cards || {});
    const sectionIds = allIds.filter((cid) => state.board.cards[cid].kind === 'section');
    const otherIds = allIds.filter((cid) => state.board.cards[cid].kind !== 'section');
    for (const cid of [...sectionIds, ...otherIds]) {
      const sIdx = state.board.spine.indexOf(cid);
      const prefix = sIdx >= 0 ? `${padIndex(sIdx)} · ` : '';
      linkSelect.appendChild(el('option', { value: cid, text: prefix + cardTitleText(cid) }));
    }
    const linkWrap = el('label', { hidden: true }, 'Относится к', linkSelect);

    const syncKindFields = () => {
      const k = kindSelect.value;
      includeWrap.hidden = k !== 'section';
      linkWrap.hidden = k === 'section';
      urlWrap.hidden = k !== 'source';
      urlErr.hidden = true;
    };
    kindSelect.onchange = syncKindFields;
    syncKindFields();

    const submitBtn = el('button', { type: 'submit', className: 'primary', text: 'Создать' });
    const form = el(
      'form',
      { id: 'new-card-form' },
      el('label', {}, 'Тип', kindSelect),
      el('label', {}, 'Заголовок', titleInput),
      el('label', {}, 'Текст', bodyInput),
      urlWrap,
      urlErr,
      includeWrap,
      linkWrap,
      el('div', { className: 'row' }, el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }), submitBtn),
    );

    const submitCreate = (params) => {
      const targetPath = state.path;
      flushPendingNudge();
      saveQueue.enqueue(async () => {
        if (state.path !== targetPath || !state.board) return;
        const wasEmpty = Object.keys(state.board.cards || {}).length === 0;
        const rects = allCardRects(state.board, state.sizes);
        const anchor = params.linkTo ? getRect(params.linkTo) : null;
        const pos = atPos && Number.isFinite(atPos.x) && Number.isFinite(atPos.y)
          ? { x: Math.round(atPos.x), y: Math.round(atPos.y) }
          : findFreePosition(rects, params.kind, anchor);
        const body = {
          path: targetPath,
          kind: params.kind,
          text: params.markdown,
          x: pos.x,
          y: pos.y,
          expect_rev: String(state.rev),
        };
        if (params.url) body.url = params.url;

        let newId;
        try {
          const created = await api.post('/api/board/card', body);
          if (state.path !== targetPath) return;
          newId = created.id;
          state.rev = String(created.rev);
        } catch (e) {
          if (e.status === 409) {
            try {
              const fresh = await fetchSnapshot(targetPath);
              if (state.path === targetPath) {
                applySnapshot(fresh);
                renderBoard();
                showBoardConflictDialog('Создание карточки', () => submitCreate(params));
              }
            } catch (re) {
              toast(re.message, true);
            }
          } else {
            toast(e.message, true);
          }
          return;
        }

        // Phase 2: card already exists with `newId`. A 409 here must retry ONLY
        // spine inclusion / linking for `newId`, never creating a duplicate card.
        const needsAttach = (params.kind === 'section' && params.include) || !!params.linkTo;
        let autoAnalyzePairs = [];
        if (needsAttach) {
          try {
            const snap = await fetchSnapshot(targetPath);
            if (state.path !== targetPath) return;
            const nextBoard = attachNewCard(snap.board, newId, {
              include: params.include,
              linkTo: params.linkTo,
            });
            const saved = await api.post('/api/board', {
              path: targetPath,
              board: nextBoard,
              expect_rev: String(snap.rev),
            });
            if (state.path !== targetPath) return;
            state.rev = String(saved.rev);
            autoAnalyzePairs = analysisPairsToTrigger(snap.board, nextBoard, 'create');
          } catch (e) {
            if (e.status === 409) {
              try {
                const fresh = await fetchSnapshot(targetPath);
                if (state.path === targetPath) {
                  applySnapshot(fresh);
                  renderBoard({ preserveFocus: false });
                  if (wasEmpty) fitBoard(true);
                  const attachLabel = params.kind === 'section' && params.include
                    ? 'Включение карточки в документ'
                    : 'Связывание карточки';
                  showBoardConflictDialog(attachLabel, () =>
                    mutateBoard(
                      attachLabel,
                      (b) => attachNewCard(b, newId, { include: params.include, linkTo: params.linkTo }),
                      { isRetry: true, onSuccess: () => focusCard(newId) },
                    ),
                  );
                }
              } catch (re) {
                toast(re.message, true);
              }
            } else {
              toast(e.message, true);
            }
            return;
          }
        }

        try {
          const fresh = await fetchSnapshot(targetPath);
          if (state.path !== targetPath) return;
          applySnapshot(fresh);
          renderBoard({ preserveFocus: false });
          if (wasEmpty) fitBoard(true);
          focusCard(newId);
          triggerAnalyses(autoAnalyzePairs);
        } catch (e) {
          toast(e.message, true);
        }
      });
    };

    form.onsubmit = (e) => {
      e.preventDefault();
      const title = titleInput.value.trim();
      if (!title) {
        titleInput.focus();
        return;
      }
      const kind = kindSelect.value;
      const url = kind === 'source' ? urlInput.value.trim() : '';
      const err = validateHttpUrl(url);
      if (err) {
        urlErr.textContent = err;
        urlErr.hidden = false;
        urlInput.focus();
        return;
      }
      const markdown = formatCardMarkdown(title, bodyInput.value);
      const include = kind === 'section' && includeCb.checked;
      const linkTo = kind !== 'section' ? linkSelect.value : '';
      closeModal();
      submitCreate({ kind, markdown, url, include, linkTo });
    };

    openModal([...modalHeader('Новая карточка'), form], '#new-card-title');
  }

  dom.newCardBtn.onclick = () => showCreateCardDialog();

  function showUnplacedDialog() {
    if (!state.unplaced.length) {
      closeModal();
      return;
    }
    const items = state.unplaced.map((u) => {
      const kindSelect = el(
        'select',
        { 'aria-label': `Тип для ${u.title || u.id}` },
        ...CARD_KINDS.map((k) => {
          const opt = el('option', { value: k, text: KIND_META[k].label });
          if (k === 'note') opt.selected = true;
          return opt;
        }),
      );
      const includeCb = el('input', { type: 'checkbox' });
      includeCb.checked = true;
      const includeWrap = el('label', { className: 'check-row', hidden: true }, includeCb, el('span', { text: 'Включить в документ' }));
      kindSelect.onchange = () => {
        includeWrap.hidden = kindSelect.value !== 'section';
      };

      const placeBtn = el('button', {
        type: 'button',
        className: 'primary',
        text: 'Положить на доску',
        onclick: () => {
          const kind = kindSelect.value;
          const include = kind === 'section' && includeCb.checked;
          const rects = allCardRects(state.board, state.sizes);
          const pos = findFreePosition(rects, kind);
          closeModal();
          mutateBoard(
            `Размещение «${u.title || u.id}» на доске`,
            (b) => placeUnplacedCard(b, u.id, { kind, x: pos.x, y: pos.y, include }),
            {
              onSuccess: async () => {
                const fresh = await fetchSnapshot(state.path);
                applySnapshot(fresh);
                renderBoard({ preserveFocus: false });
                focusCard(u.id);
                toast('Карточка добавлена на доску');
              },
            },
          );
        },
      });

      return el(
        'div',
        { className: 'unplaced-item' },
        el('div', { className: 'unplaced-head' }, el('strong', { text: u.title || u.id }), el('span', { className: 'mono label', text: `cards/${u.id}.md` })),
        u.error
          ? el('div', { className: 'notice', text: u.error })
          : u.preview
            ? el('div', { className: 'unplaced-preview', text: u.preview })
            : null,
        el('div', { className: 'unplaced-controls' }, kindSelect, includeWrap, placeBtn),
      );
    });

    openModal([
      ...modalHeader('Файлы вне доски', `cards/ · ${state.unplaced.length}`),
      el('p', { text: 'Эти файлы лежат в папке cards/, но ещё не добавлены в board.json.' }),
      el('div', { className: 'unplaced-list' }, ...items),
      el('div', { className: 'row' }, el('button', { type: 'button', 'data-cancel': true, text: 'Закрыть' })),
    ]);
  }

  dom.unplacedBtn.onclick = () => showUnplacedDialog();

  // ---------------------------------------------------------------------------
  // Create board (empty or split from document)
  // ---------------------------------------------------------------------------

  function showCreateBoardDialog({ fromDoc = null } = {}) {
    const isSplit = !!fromDoc;
    const defaultName = isSplit ? defaultBoardPathFromDoc(fromDoc) : '';
    const pathInput = el('input', {
      id: 'new-board-path',
      autocomplete: 'off',
      required: true,
      placeholder: 'например, statya или notes/statya',
      value: defaultName,
    });
    const errEl = el('div', { className: 'field-error', hidden: true });
    const submitBtn = el('button', {
      type: 'submit',
      className: 'primary',
      text: isSplit ? 'Разложить на доску' : 'Создать доску',
    });

    const form = el(
      'form',
      { id: 'create-board-form' },
      isSplit
        ? el('p', {
            text: `Документ «${fromDoc}» будет разбит по заголовкам H2 на отдельные карточки. Исходный файл останется без изменений.`,
          })
        : el('p', { text: 'Будет создана папка доски с board.json.' }),
      el('label', {}, 'Папка доски', pathInput),
      errEl,
      el('div', { className: 'row' }, el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }), submitBtn),
    );

    form.onsubmit = async (e) => {
      e.preventDefault();
      const boardPath = pathInput.value.trim();
      if (!boardPath) {
        pathInput.focus();
        return;
      }
      errEl.hidden = true;
      submitBtn.disabled = true;
      try {
        const payload = isSplit ? { path: boardPath, from: fromDoc } : { path: boardPath };
        await api.post('/api/board/create', payload);
        closeModal();
        await refreshLibrary();
        await openBoard(boardPath, { skipDirtyCheck: true });
        toast(isSplit ? 'Документ разложен на доску' : 'Доска создана');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
        submitBtn.disabled = false;
      }
    };

    openModal(
      [...modalHeader(isSplit ? 'Разложить документ на доску' : 'Новая доска', isSplit ? fromDoc : ''), form],
      '#new-board-path',
    );
    pathInput.select();
  }

  // ---------------------------------------------------------------------------
  // Read-only assembled text & Build .md
  // ---------------------------------------------------------------------------

  async function loadAssembledText() {
    const res = await api.get('/api/board/text?path=' + encodeURIComponent(state.path));
    state.readerText = res.text || '';
    state.readerRanges = res.ranges || [];
    state.readerFingerprint = assembledTextFingerprint(res);
  }

  function showReaderQuoteModal(slice) {
    const paragraphs = slice.text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const quoteInput = el('textarea', {
      id: 'reader-quote-text',
      placeholder: 'Выделите или оставьте нужную цитату из раздела…',
    });
    quoteInput.value = paragraphs[0] || slice.text.trim();

    const picks = paragraphs.length > 1
      ? el(
          'div',
          { className: 'quick-list' },
          ...paragraphs.slice(0, 6).map((p, idx) =>
            el('button', {
              type: 'button',
              className: 'quick-btn',
              text: `Абзац ${idx + 1}: ${p.slice(0, 42)}${p.length > 42 ? '…' : ''}`,
              onclick: () => {
                quoteInput.value = p;
                quoteInput.focus();
              },
            }),
          ),
        )
      : null;

    const form = el(
      'form',
      {},
      picks,
      el('label', {}, 'Цитата для вопроса агенту', quoteInput),
      el(
        'div',
        { className: 'row' },
        el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }),
        el('button', { type: 'submit', className: 'primary', text: 'Спросить по цитате' }),
      ),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      const text = quoteInput.value.trim();
      if (!text) {
        quoteInput.focus();
        return;
      }
      const start = Math.max(0, slice.text.indexOf(text));
      const end = start + text.length;
      closeModal();
      boardChat?.openForExcerpt({ type: 'excerpt', id: slice.id, text, start, end });
    };
    openModal([...modalHeader('Цитата из раздела', cardTitleText(slice.id)), form], '#reader-quote-text');
  }

  function updateReaderSelectionButton() {
    if (state.mode !== 'read') {
      hideSelectionAsk();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      hideSelectionAsk();
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      hideSelectionAsk();
      return;
    }
    const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    const fragEl = anchorEl?.closest?.('#reading .fragment[data-id]');
    if (!fragEl) {
      hideSelectionAsk();
      return;
    }
    const cardId = fragEl.dataset.id;
    const slice = sliceAssembledText(state.readerText, state.readerRanges).find((s) => s.id === cardId);
    const raw = slice?.text || '';
    const idx = raw.indexOf(text);
    const start = idx >= 0 ? idx : 0;
    const end = start + text.length;
    state.pendingSelectionExcerpt = { type: 'excerpt', id: cardId, text, start, end };

    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      hideSelectionAsk();
      return;
    }
    dom.selectionAsk.hidden = false;
    const bw = dom.selectionAsk.offsetWidth || 98;
    const bh = dom.selectionAsk.offsetHeight || 32;
    const left = Math.max(8, Math.min(Math.round(rect.left + rect.width / 2 - bw / 2), window.innerWidth - bw - 8));
    const top = Math.max(8, rect.top - bh - 8);
    dom.selectionAsk.style.left = `${left}px`;
    dom.selectionAsk.style.top = `${top}px`;
  }

  dom.reader.addEventListener('mouseup', () => requestAnimationFrame(updateReaderSelectionButton));
  dom.reader.addEventListener('keyup', () => requestAnimationFrame(updateReaderSelectionButton));
  dom.reader.addEventListener('scroll', hideSelectionAsk);
  dom.selectionAskBtn?.addEventListener('click', () => {
    if (state.mode !== 'read' || !state.pendingSelectionExcerpt) return;
    const ref = state.pendingSelectionExcerpt;
    hideSelectionAsk();
    try {
      window.getSelection()?.removeAllRanges();
    } catch {}
    boardChat?.openForExcerpt(ref);
  });

  function renderReader() {
    const slices = sliceAssembledText(state.readerText, state.readerRanges);
    const frag = document.createDocumentFragment();
    frag.appendChild(
      el(
        'div',
        { className: 'folio' },
        el('span', { className: 'reader-folio-left' }, makeIcon('file', 15), el('span', { text: 'Только чтение · Щелчок открывает раздел' })),
        el(
          'button',
          {
            type: 'button',
            className: 'reader-ask-btn',
            id: 'reader-ask-doc',
            onclick: () => boardChat?.openForDocument(),
          },
          makeIcon('spark', 14),
          el('span', { text: 'Спросить по тексту' }),
        ),
      ),
    );

    if (!slices.length) {
      frag.appendChild(el('p', { className: 'label', text: 'В документе пока нет разделов.' }));
    } else {
      for (const slice of slices) {
        const sec = el('section', {
          className: 'fragment md',
          role: 'button',
          tabindex: '0',
          dataset: { id: slice.id },
        });
        // Uses Kupu's built-in safe Markdown renderer (same as editor #preview).
        sec.innerHTML = window.MD.render(slice.text, true);
        sec.onclick = () => {
          if (window.getSelection()?.toString()) return;
          handleOpenCard(slice.id, 'read');
        };
        sec.onkeydown = (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenCard(slice.id, 'read');
          }
        };
        const quoteBtn = el(
          'button',
          {
            type: 'button',
            className: 'fragment-quote-btn',
            title: 'Выбрать цитату из раздела для агента',
            'aria-label': `Спросить по цитате из раздела «${cardTitleText(slice.id)}»`,
            onclick: (e) => {
              e.stopPropagation();
              showReaderQuoteModal(slice);
            },
          },
          makeIcon('quote', 13),
          el('span', { text: 'Цитата' }),
        );
        frag.appendChild(el('div', { className: 'fragment-wrap' }, sec, quoteBtn));
      }
    }
    dom.reading.replaceChildren(frag);
  }

  function findProblemSectionId() {
    return (state.board?.spine || []).find((id) => state.cards[id]?.missing || state.cards[id]?.error) || null;
  }

  async function openReadView({ preserveScroll = false } = {}) {
    if (!state.path) return;
    flushPendingNudge();
    try {
      await loadAssembledText();
      applyModeUI('read');
      renderReader();
      dom.reader.scrollTop = preserveScroll ? state.readerScroll : 0;
    } catch (e) {
      const badId = findProblemSectionId();
      if (badId && state.cards[badId]?.missing) {
        showMissingDialog(badId);
      } else {
        toast(e.message, true);
      }
    }
  }

  dom.canvasBtn.onclick = () => {
    if (state.mode === 'read') state.readerScroll = dom.reader.scrollTop;
    applyModeUI('board');
    renderBoard();
  };
  dom.readBtn.onclick = () => openReadView({ preserveScroll: false });

  async function runBuild(force = false) {
    if (!state.path) return;
    flushPendingNudge();
    try {
      const res = await api.post('/api/board/build', { path: state.path, force });
      await refreshLibrary();
      openModal([
        ...modalHeader('Документ собран', 'Собрать .md'),
        el('p', { text: 'Разделы собраны по порядку spine и записаны в файл:' }),
        el('div', { className: 'mono build-out-path', text: res.out }),
        el(
          'div',
          { className: 'row' },
          el('button', { type: 'button', 'data-cancel': true, text: 'Закрыть' }),
          el('button', {
            type: 'button',
            className: 'primary',
            text: 'Открыть .md',
            onclick: () => {
              closeModal();
              openDoc(res.out);
            },
          }),
        ),
      ]);
    } catch (e) {
      if (e.status === 409 && !force) {
        openModal([
          ...modalHeader('Сборка остановлена', 'Собрать .md'),
          el('p', {
            className: 'notice',
            text: 'Итоговый файл был отредактирован вручную или не совпадает с последней сборкой Kupu. Правки на диске сохранены.',
          }),
          el('p', { className: 'mono build-err-detail', text: e.message }),
          el('p', { text: 'Перезаписать файл принудительно? Ручные изменения в итоговом .md будут потеряны.' }),
          el(
            'div',
            { className: 'row' },
            el('button', { type: 'button', 'data-cancel': true, text: 'Отмена' }),
            el('button', {
              type: 'button',
              className: 'primary danger-btn',
              text: 'Перезаписать файл',
              onclick: () => {
                closeModal();
                runBuild(true);
              },
            }),
          ),
        ]);
        return;
      }
      const badId = findProblemSectionId();
      if (badId && state.cards[badId]?.missing) {
        showMissingDialog(badId);
        return;
      }
      openModal([
        ...modalHeader('Сборка остановлена', 'Собрать .md'),
        el('p', { className: 'notice', text: e.message }),
        el(
          'div',
          { className: 'row' },
          badId
            ? el('button', {
                type: 'button',
                text: 'Показать на доске',
                onclick: () => {
                  closeModal();
                  if (state.mode !== 'board') applyModeUI('board');
                  renderBoard();
                  focusCard(badId);
                },
              })
            : null,
          el('button', { type: 'button', className: 'primary', 'data-cancel': true, text: 'Закрыть' }),
        ),
      ]);
    }
  }

  dom.buildBtn.onclick = () => runBuild(false);

  // ---------------------------------------------------------------------------
  // Keyboard help & global board shortcuts
  // ---------------------------------------------------------------------------

  function showKeyboardHelp() {
    const items = [
      ['Tab · Shift Tab', 'Обойти элементы и карточки'],
      ['Enter на поле', 'Меню «Карточка / Диалог» в центре экрана'],
      ['Enter · Пробел на карточке', 'Открыть карточку в редакторе'],
      ['⌘ / Ctrl + Enter', 'Спросить агента по выделенному тексту'],
      ['Alt + ↑ ↓', 'Изменить порядок в списке разделов'],
      ['Alt + стрелки', 'Сдвинуть карточку на доске'],
      ['Стрелки · Колесо', 'Переместить обзор на поле'],
      ['⌘ / Ctrl + колесо · + · − · 0', 'Масштаб и показать все карточки'],
      ['N', 'Создать карточку'],
      ['Esc', 'Закрыть меню/диалог, отменить связь или вернуться на доску'],
    ];
    const dl = el('dl');
    for (const [k, desc] of items) {
      dl.append(el('dt', { text: k }), el('dd', { text: desc }));
    }
    openModal([...modalHeader('Управление с клавиатуры'), dl]);
  }

  dom.keysBtn.onclick = () => showKeyboardHelp();

  document.addEventListener('keydown', (e) => {
    if (state.mode !== 'board' && state.mode !== 'read') return;
    if (dom.modal.open || e.defaultPrevented) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;

    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && state.mode === 'read') {
      updateReaderSelectionButton();
      if (state.pendingSelectionExcerpt) {
        e.preventDefault();
        const ref = state.pendingSelectionExcerpt;
        hideSelectionAsk();
        boardChat?.openForExcerpt(ref);
      }
      return;
    }

    if (e.key === 'Escape') {
      if (dom.ctxMenu && !dom.ctxMenu.hidden) {
        e.preventDefault();
        hideContextMenu({ restoreFocus: true });
        return;
      }
      if (!dom.tip.hidden) {
        e.preventDefault();
        hideTip();
        return;
      }
      if (cancelLinkDrag()) {
        e.preventDefault();
        return;
      }
      if (boardChat?.getPlace?.() === 'float') {
        e.preventDefault();
        boardChat.closeToBubble();
        return;
      }
      if (document.querySelector('details[open]')) return;
      if (state.mode === 'read') {
        dom.canvasBtn.click();
      } else if (!dom.orderList.hidden) {
        setOrderOpen(false);
        dom.orderBtn.focus();
      }
      return;
    }

    if (state.mode !== 'board' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target === dom.plane && e.key === 'Enter') {
      e.preventDefault();
      const r = dom.plane.getBoundingClientRect();
      showCanvasActionMenu(r.left + r.width / 2, r.top + r.height / 2);
      return;
    }
    if (e.key === '?') {
      e.preventDefault();
      showKeyboardHelp();
      return;
    }
    if (e.code === 'KeyN') {
      e.preventDefault();
      showCreateCardDialog();
      return;
    }
    if (!state.board || !Object.keys(state.board.cards || {}).length) return;
    if (e.key === '0' || e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      fitBoard(false);
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomTo(state.view.zoom + 0.1);
    } else if (e.key === '-') {
      e.preventDefault();
      zoomTo(state.view.zoom - 0.1);
    } else if (e.target === dom.plane && e.key.startsWith('Arrow')) {
      e.preventDefault();
      state.view.dx += e.key === 'ArrowLeft' ? 60 : e.key === 'ArrowRight' ? -60 : 0;
      state.view.dy += e.key === 'ArrowUp' ? 60 : e.key === 'ArrowDown' ? -60 : 0;
      paintTransform();
    }
  });

  // ---------------------------------------------------------------------------
  // Lifecycle: openBoard, returnFromCard, closeBoard, poll
  // ---------------------------------------------------------------------------

  async function openBoard(boardPath, { skipDirtyCheck = false, preserveView = false, historyMode = 'push' } = {}) {
    if (!skipDirtyCheck && (state.mode === 'doc' || state.mode === 'card-edit') && canLeaveDoc && !canLeaveDoc()) return false;
    const lib = $('#library');
    if (lib) lib.open = false;

    const gen = ++state.loadGen;
    try {
      const snap = await fetchSnapshot(boardPath);
      if (gen !== state.loadGen) return false;
      const sameBoard = state.path === boardPath;
      if (!sameBoard) state.lastLayoutUndo = null;
      state.path = boardPath;
      state.needsFitOnReturn = false;
      applySnapshot(snap);
      applyModeUI('board');
      renderBoard({ preserveFocus: false });
      if (!preserveView || !sameBoard) {
        fitBoard(true);
      }
      boardChat?.setActiveBoard?.(boardPath);
      syncHash(boardHash(boardPath), historyMode);
      refreshLibrary().catch(() => {});
      return true;
    } catch (e) {
      if (gen === state.loadGen) toast(e.message, true);
      return false;
    }
  }

  async function openBoardCard(boardPath, cardId, { skipDirtyCheck = false, historyMode = 'push' } = {}) {
    if (!skipDirtyCheck && (state.mode === 'doc' || state.mode === 'card-edit') && canLeaveDoc && !canLeaveDoc()) return false;
    const lib = $('#library');
    if (lib) lib.open = false;

    if (state.path === boardPath && state.board && state.cards[cardId]) {
      const fromMode = state.mode === 'read' ? 'read' : 'board';
      return handleOpenCard(cardId, fromMode, { historyMode });
    }

    const gen = ++state.loadGen;
    try {
      const snap = await fetchSnapshot(boardPath);
      if (gen !== state.loadGen) return false;
      if (!snap.cards?.[cardId]) {
        toast(`Карточка ${cardId} не найдена на доске`, true);
        return false;
      }
      state.path = boardPath;
      state.lastLayoutUndo = null;
      state.needsFitOnReturn = true;
      applySnapshot(snap);
      boardChat?.setActiveBoard?.(boardPath);
      refreshLibrary().catch(() => {});
      return handleOpenCard(cardId, 'board', { historyMode });
    } catch (e) {
      if (gen === state.loadGen) toast(e.message, true);
      return false;
    }
  }

  async function returnFromCard({ historyMode = 'push' } = {}) {
    if (!state.path) return;
    const targetMode = state.originMode === 'read' ? 'read' : 'board';
    const cardId = state.activeCardId;
    try {
      const snap = await fetchSnapshot(state.path);
      applySnapshot(snap);
    } catch (e) {
      toast(e.message, true);
    }
    syncHash(boardHash(state.path), historyMode);
    if (targetMode === 'read') {
      await openReadView({ preserveScroll: true });
      if (cardId) {
        dom.reading.querySelector(`.fragment[data-id="${CSS.escape(cardId)}"]`)?.focus({ preventScroll: true });
      }
    } else {
      applyModeUI('board');
      renderBoard({ preserveFocus: false });
      if (state.needsFitOnReturn) {
        state.needsFitOnReturn = false;
        fitBoard(true);
      } else if (cardId && state.board?.cards?.[cardId]) {
        focusCard(cardId);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Source analysis modal (details, quotes, errors, harness/model picker)
  // ---------------------------------------------------------------------------

  function makeErrorBlock(rawError, headingText = '') {
    const { short, technical } = humanizeAnalysisError(rawError);
    const box = el('div', { className: 'notice' });
    if (headingText) box.appendChild(el('div', { className: 'label', text: headingText }));
    box.appendChild(el('div', { text: short }));
    if (technical) {
      const det = el(
        'details',
        { className: 'tech-details' },
        el('summary', { text: 'Технические подробности' }),
        el('pre', { text: technical }),
      );
      box.appendChild(det);
    }
    return box;
  }

  function formatAnalysisTime(atSecs) {
    if (!Number.isFinite(atSecs) || atSecs <= 0) return '';
    try {
      return new Date(atSecs * 1000).toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function renderAnalysisDetailContent(modalSt, detail) {
    const { cardId, sectionId, contentEl, rerunBtn, openUrlBtn, eyebrowEl } = modalSt;
    if (eyebrowEl) eyebrowEl.textContent = `Разбор · ${cardTitleText(sectionId)}`;

    const a = detail || analysisForPair(cardId, sectionId);
    const nextFp = JSON.stringify([sectionId, a || null, state.board?.cards?.[cardId]?.url || '']);
    if (modalSt.lastDetailFp === nextFp) return;
    modalSt.lastDetailFp = nextFp;
    const isActive = a?.state === 'queued' || a?.state === 'running';
    if (rerunBtn) {
      rerunBtn.disabled = !!isActive;
      rerunBtn.textContent = a ? 'Разобрать заново' : 'Разобрать';
    }

    const cardMeta = state.board?.cards?.[cardId];
    const safeUrl = (a?.url && !validateHttpUrl(a.url) ? a.url : null) ||
      (cardMeta?.url && !validateHttpUrl(cardMeta.url) ? cardMeta.url : null);
    if (openUrlBtn) {
      openUrlBtn.hidden = !safeUrl;
      openUrlBtn.onclick = safeUrl ? () => window.open(safeUrl, '_blank', 'noopener,noreferrer') : null;
    }

    const nodes = [];
    if (!a) {
      nodes.push(el('p', { className: 'label', text: 'Этот источник ещё не разбирался для выбранного раздела.' }));
      contentEl.replaceChildren(...nodes);
      return;
    }

    const badge = analysisBadge(a);
    const badgesRow = el('div', { className: 'analysis-badges' }, makeTagEl(badge.icon, badge.label, badge.tone));
    if (a.state === 'done' && a.read === 'partial') {
      badgesRow.appendChild(makeTagEl('partial', 'Прочитано не полностью', 'partial'));
    }
    if (a.stale && !isActive) {
      badgesRow.appendChild(makeTagEl('time', 'Устарело', 'stale'));
    }
    nodes.push(badgesRow);

    if (a.state === 'queued') {
      nodes.push(el('p', { text: 'Разбор поставлен в очередь. Как только освободится слот, агент прочитает источник.' }));
    } else if (a.state === 'running') {
      nodes.push(el('p', { text: 'Агент читает источник и сравнивает его с разделом. Результат появится автоматически.' }));
    }

    if (a.fetch_error) {
      nodes.push(makeErrorBlock(a.fetch_error, 'Страница по ссылке не открылась'));
    }
    if (a.error && !(a.state === 'failed' && a.fetch_error && a.error.includes(a.fetch_error))) {
      nodes.push(
        makeErrorBlock(
          a.error,
          a.state === 'done' ? 'Повторный разбор не удался · показан прежний результат' : 'Причина ошибки',
        ),
      );
    }

    if (a.what || a.effect) {
      const pair = el('div', { className: 'pair' });
      if (a.what) pair.append(el('span', { className: 'label', text: 'Что это' }), el('div', { text: a.what }));
      if (a.effect) pair.append(el('span', { className: 'label', text: 'Как влияет' }), el('div', { text: a.effect }));
      nodes.push(pair);
    }

    if (a.details) {
      nodes.push(el('p', { className: 'analysis-details', text: a.details }));
    }

    if (a.quote_source || a.quote_section) {
      const quotesWrap = el('div', { className: 'analysis-quotes' });
      if (a.quote_source) {
        quotesWrap.appendChild(
          el(
            'blockquote',
            { className: 'quote-block' },
            el('div', { className: 'label', text: 'Цитата из источника' }),
            el('p', { text: a.quote_source }),
          ),
        );
      }
      if (a.quote_section) {
        quotesWrap.appendChild(
          el(
            'blockquote',
            { className: 'quote-block section-quote' },
            el('div', { className: 'label', text: 'Цитата из раздела' }),
            el('p', { text: a.quote_section }),
          ),
        );
      }
      nodes.push(quotesWrap);
    }

    const metaParts = [];
    if (a.harness) {
      metaParts.push(el('span', { text: `${a.harness} · ${a.model || 'модель по умолчанию'}` }));
    }
    const when = formatAnalysisTime(a.at);
    if (when) metaParts.push(el('span', { text: when }));
    if (safeUrl) {
      metaParts.push(
        el('a', {
          href: safeUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: safeUrl,
        }),
      );
    }
    if (metaParts.length) {
      nodes.push(el('div', { className: 'analysis-meta' }, ...metaParts));
    }

    contentEl.replaceChildren(...nodes);
  }

  async function fetchAndRenderAnalysisDetail(modalSt) {
    const reqId = ++modalSt.detailReq;
    const { cardId, sectionId } = modalSt;
    const targetPath = state.path;
    renderAnalysisDetailContent(modalSt, analysisForPair(cardId, sectionId));
    try {
      const detail = await api.get(
        '/api/board/analysis?path=' +
          encodeURIComponent(targetPath) +
          '&card=' +
          encodeURIComponent(cardId) +
          '&section=' +
          encodeURIComponent(sectionId),
      );
      if (state.openAnalysisModal !== modalSt || modalSt.detailReq !== reqId || state.path !== targetPath) return;
      renderAnalysisDetailContent(modalSt, detail);
    } catch {
      // Summary already rendered; 404 simply means no analysis exists yet for this pair.
    }
  }

  function renderAnalysisTabs(modalSt) {
    const { cardId, tabsEl } = modalSt;
    if (!tabsEl) return;
    const summary = summarizeCardAnalyses(analysesForCard(cardId), state.board?.spine || []);
    const orderedIds = [];
    const seen = new Set();
    for (const item of summary?.items || []) {
      if (!seen.has(item.section)) {
        seen.add(item.section);
        orderedIds.push(item.section);
      }
    }
    for (const secId of linkedSectionsForSource(state.board, cardId)) {
      if (!seen.has(secId)) {
        seen.add(secId);
        orderedIds.push(secId);
      }
    }
    if (orderedIds.length <= 1) {
      tabsEl.hidden = true;
      tabsEl.replaceChildren();
      return;
    }
    tabsEl.hidden = false;
    tabsEl.replaceChildren(
      ...orderedIds.map((secId) => {
        const a = analysisForPair(cardId, secId);
        const badge = a ? analysisBadge(a) : null;
        return el(
          'button',
          {
            type: 'button',
            className: 'analysis-tab' + (secId === modalSt.sectionId ? ' active' : ''),
            'aria-pressed': String(secId === modalSt.sectionId),
            onclick: () => {
              if (modalSt.sectionId === secId) return;
              modalSt.sectionId = secId;
              renderAnalysisTabs(modalSt);
              fetchAndRenderAnalysisDetail(modalSt);
            },
          },
          el('span', { text: cardTitleText(secId) }),
          badge ? el('span', { className: `mono ${badge.tone}`, text: ` · ${badge.label}` }) : null,
        );
      }),
    );
  }

  function refreshOpenAnalysisModal() {
    const modalSt = state.openAnalysisModal;
    if (!modalSt || !dom.modal.open) return;
    renderAnalysisTabs(modalSt);
    fetchAndRenderAnalysisDetail(modalSt);
  }

  function showAnalysisModal(cardId, preferredSectionId = null) {
    const summary = summarizeCardAnalyses(analysesForCard(cardId), state.board?.spine || []);
    const linked = linkedSectionsForSource(state.board, cardId);
    const sectionId =
      preferredSectionId ||
      summary?.primary?.section ||
      linked[0] ||
      null;
    if (!sectionId) {
      handleOpenCard(cardId, 'board');
      return;
    }

    const eyebrowEl = el('div', { className: 'eyebrow', text: `Разбор · ${cardTitleText(sectionId)}` });
    const headingEl = el('h2', { id: 'board-modal-heading', text: cardTitleText(cardId) });
    const tabsEl = el('div', { className: 'analysis-tabs', hidden: true });
    const contentEl = el('div', { className: 'analysis-content' });

    // "Кто разбирает" harness/model selector stored in localStorage.
    const harnessSelect = el(
      'select',
      { id: 'analysis-harness', 'aria-label': 'Агент для разбора' },
      ...ANALYSIS_HARNESSES.map((h) => el('option', { value: h, text: h })),
    );
    harnessSelect.value = getAnalysisHarness();

    const modelSelect = el(
      'select',
      { id: 'analysis-model', 'aria-label': 'Модель для разбора' },
      el('option', { value: '', text: 'По умолчанию' }),
    );
    const coddyWarn = el('div', {
      className: 'coddy-warn',
      text: 'слабее защищён от вредных страниц: есть доступ в сеть',
      hidden: harnessSelect.value !== 'coddy',
    });

    async function populateModels(harness) {
      const savedModel = getAnalysisModel(harness);
      modelSelect.replaceChildren(el('option', { value: '', text: 'По умолчанию' }));
      if (savedModel) {
        modelSelect.appendChild(el('option', { value: savedModel, text: savedModel }));
        modelSelect.value = savedModel;
      }
      const models = await loadAnalysisModels(harness);
      if (harnessSelect.value !== harness) return;
      modelSelect.replaceChildren(el('option', { value: '', text: 'По умолчанию' }));
      for (const m of models) {
        modelSelect.appendChild(el('option', { value: m, text: m }));
      }
      if (savedModel && !models.includes(savedModel)) {
        modelSelect.appendChild(el('option', { value: savedModel, text: savedModel }));
      }
      modelSelect.value = savedModel;
    }

    harnessSelect.onchange = () => {
      const h = harnessSelect.value;
      setAnalysisHarness(h);
      coddyWarn.hidden = h !== 'coddy';
      populateModels(h);
    };
    modelSelect.onchange = () => {
      setAnalysisModel(harnessSelect.value, modelSelect.value);
    };
    populateModels(harnessSelect.value);

    const pickerBlock = el(
      'div',
      { className: 'analysis-picker' },
      el('div', { className: 'label', text: 'Кто разбирает' }),
      el('div', { className: 'analysis-picker-grid' }, harnessSelect, modelSelect),
      coddyWarn,
    );

    const openCardBtn = el('button', {
      type: 'button',
      text: 'Открыть карточку',
      onclick: () => handleOpenCard(cardId, 'board'),
    });
    const openUrlBtn = el('button', {
      type: 'button',
      text: 'Открыть ссылку',
      hidden: true,
    });
    const toSectionBtn = el('button', {
      type: 'button',
      text: 'К разделу',
      onclick: () => handleOpenCard(modalSt.sectionId, 'board'),
    });
    const askAnalysisBtn = el('button', {
      type: 'button',
      text: 'Спросить по выводу',
      onclick: () => {
        closeModal();
        boardChat?.openForAnalysis?.(cardId, modalSt.sectionId);
      },
    });
    const rerunBtn = el('button', {
      type: 'button',
      className: 'primary',
      text: 'Разобрать заново',
      onclick: () => startAnalysis(cardId, modalSt.sectionId, { force: true, silent: false }),
    });

    const actionsRow = el('div', { className: 'row analysis-actions' }, openCardBtn, openUrlBtn, toSectionBtn, askAnalysisBtn, rerunBtn);

    const modalSt = {
      cardId,
      sectionId,
      eyebrowEl,
      tabsEl,
      contentEl,
      rerunBtn,
      openUrlBtn,
      detailReq: 0,
      lastDetailFp: '',
    };
    renderAnalysisTabs(modalSt);

    openModal([eyebrowEl, headingEl, tabsEl, contentEl, pickerBlock, actionsRow], null, { wide: true });
    state.openAnalysisModal = modalSt;
    fetchAndRenderAnalysisDetail(modalSt);
  }

  function closeBoard() {
    hideTip();
    flushPendingNudge();
    closeModal();
    state.path = null;
    state.board = null;
    state.rev = null;
    state.cards = {};
    state.unplaced = [];
    state.analyses = [];
    state.activeCardId = null;
    state.drag = null;
    state.fingerprint = '';
    state.lastLayoutUndo = null;
    state.needsFitOnReturn = false;
    state.bornIds.clear();
    state.refIds.clear();
    boardChat?.detachBoard?.();
    applyModeUI('doc');
  }

  async function refreshFromServer() {
    if (!state.path) return false;
    const targetPath = state.path;
    const snap = await fetchSnapshot(targetPath);
    if (state.path !== targetPath) return false;
    applySnapshot(snap);
    if (state.mode === 'board') {
      renderBoard({ preserveFocus: true });
      refreshOpenAnalysisModal();
    } else if (state.mode === 'read') {
      const prevScroll = dom.reader.scrollTop;
      await loadAssembledText();
      if (state.mode === 'read' && state.path === targetPath) {
        renderReader();
        dom.reader.scrollTop = prevScroll;
      }
    }
    return true;
  }

  function highlightBorn(ids) {
    state.bornIds = new Set(ids || []);
    dom.cards.querySelectorAll('.card[data-id]').forEach((cardEl) => {
      cardEl.classList.toggle('born', state.bornIds.has(cardEl.dataset.id));
    });
  }

  function paintRefCards(ids) {
    state.refIds = new Set(ids || []);
    dom.cards.querySelectorAll('.card[data-id]').forEach((cardEl) => {
      cardEl.classList.toggle('ref', state.refIds.has(cardEl.dataset.id));
    });
  }

  function getPlaneRect() {
    const r = dom.plane.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }

  function getCardScreenRect(id) {
    const cardEl = dom.cards.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
    if (!cardEl) return null;
    const r = cardEl.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }

  function toScreen(wx, wy) {
    const r = dom.plane.getBoundingClientRect();
    return {
      x: r.left + state.view.dx + wx * state.view.zoom,
      y: r.top + state.view.dy + wy * state.view.zoom,
    };
  }

  function toWorld(clientX, clientY) {
    return screenToWorld(state.view, clientX, clientY, dom.plane.getBoundingClientRect());
  }

  function panCardAboveChat(cardId, chatTopPx) {
    const cardRectScreen = getCardScreenRect(cardId);
    const plane = getPlaneRect();
    if (!cardRectScreen || !plane.height) return;
    const maxBottom = chatTopPx - 14;
    if (cardRectScreen.bottom > maxBottom) {
      const shiftY = maxBottom - cardRectScreen.bottom;
      const minTop = plane.top + 12;
      const clampedShift = cardRectScreen.top + shiftY < minTop ? minTop - cardRectScreen.top : shiftY;
      state.view.dy += clampedShift;
      // Also center card horizontally if it's clipped off screen.
      const cardMidX = (cardRectScreen.left + cardRectScreen.right) / 2;
      const planeMidX = plane.left + plane.width / 2;
      if (cardRectScreen.left < plane.left + 8 || cardRectScreen.right > plane.right - 8) {
        state.view.dx += planeMidX - cardMidX;
      }
      paintTransform();
    }
  }

  async function poll() {
    if (!state.path) return;
    if (state.mode !== 'board' && state.mode !== 'read') return;
    if (state.drag || state.polling || saveQueue.busy || state.nudgeTimer || state.conflictOpen) return;
    const targetPath = state.path;
    const modeNow = state.mode;
    state.polling = true;
    try {
      if (modeNow === 'read') {
        // Compare /api/board/text directly so deep section edits beyond the
        // 240-character preview update the read-only view while keeping scroll.
        const [textRes, snap] = await Promise.all([
          api.get('/api/board/text?path=' + encodeURIComponent(targetPath)).catch(() => null),
          fetchSnapshot(targetPath).catch(() => null),
        ]);
        if (state.path !== targetPath || state.drag || saveQueue.busy || state.nudgeTimer) return;
        if (snap && snapshotFingerprint(snap) !== state.fingerprint) {
          applySnapshot(snap);
        }
        if (textRes && state.mode === 'read') {
          const nextFp = assembledTextFingerprint(textRes);
          if (nextFp !== state.readerFingerprint) {
            const prevScroll = dom.reader.scrollTop;
            state.readerText = textRes.text || '';
            state.readerRanges = textRes.ranges || [];
            state.readerFingerprint = nextFp;
            renderReader();
            dom.reader.scrollTop = prevScroll;
          }
        }
        return;
      }

      const snap = await fetchSnapshot(targetPath);
      if (state.path !== targetPath || state.drag || saveQueue.busy || state.nudgeTimer) return;
      const fp = snapshotFingerprint(snap);
      if (fp !== state.fingerprint) {
        applySnapshot(snap);
        if (state.mode === 'board') {
          renderBoard({ preserveFocus: true });
          refreshOpenAnalysisModal();
        }
      }
    } catch {
      // Polling errors are non-fatal; next tick will retry.
    } finally {
      state.polling = false;
    }
  }

  return {
    openBoard,
    openBoardCard,
    closeBoard,
    returnFromCard,
    showCreateBoardDialog,
    poll,
    setBoardChat: (ctrl) => { boardChat = ctrl; },
    getActiveBoardPath: () => state.path,
    getActiveCardId: () => state.activeCardId,
    getMode: () => state.mode,
    getBoard: () => state.board,
    getRev: () => state.rev,
    getAnalyses: () => state.analyses,
    getCardTitle: cardTitleText,
    getCardWorldRect: getRect,
    getCardScreenRect,
    getPlaneRect,
    toScreen,
    toWorld,
    panCardAboveChat,
    focusCard,
    highlightBorn,
    paintRefCards,
    triggerAnalyses,
    refreshFromServer,
    openModal,
    closeModal,
    showContextMenu,
    hideContextMenu,
  };
}
