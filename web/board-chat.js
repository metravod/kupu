// DOM controller for Stage 3 board agent chat:
// - Floating world-anchored window & docked side/bottom inspector sharing one #board-chat widget
// - Context chips (card, excerpt, analysis, document) & empty-board default
// - Live SSE stream (/api/chats/:id/events), FIFO queue & cancel (DELETE /api/board/chat/queued)
// - Bubble indicator & explicit-permission browser notifications
// - Interactive server proposals (checkboxes, link origin, dependencies, apply, server undo)

import {
  refKey,
  toApiRef,
  addRefUnique,
  removeRefAt,
  replaceEntryRef,
  refCardIds,
  refLabel,
  quickPromptsForContext,
  stripProposalBlock,
  proposalEffectiveState,
  describeProposalItem,
  resolveCreatedPairsForAnalysis,
  placeFloatingChat,
  placeBubble,
} from './board-chat.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICONS = {
  spark: 'M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z',
  bell: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0',
  bellOff: 'M13.73 21a2 2 0 0 1-3.46 0M18.63 13A17.89 17.89 0 0 1 18 8M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14M18 8a6 6 0 0 0-9.33-5M2 2l20 20',
  plus: 'M5 12h14M12 5v14',
  dock: 'M3 4h18v16H3zM14 4v16',
  undock: 'M3 4h18v16H3zM8 9h8v6H8z',
  close: 'M6 6l12 12M18 6 6 18',
  send: 'M5 12h14M13 5l7 7-7 7',
  card: 'M5 3h10l4 4v14H5zM14 3v5h5',
  file: 'M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h6',
  quote: 'M7 7h4v5H7zM14 7h4v5h-4zM7 12c0 3 2 5 4 5M14 12c0 3 2 5 4 5',
  link: 'M9 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M15 10a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2',
  undo: 'M3 9h12a5 5 0 1 1 0 10H9M7 5 3 9l4 4',
  check: 'M4 12l5 5L20 6',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
};

function icon(name, size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('stroke-width', '1.85');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', ICONS[name] || ICONS.spark);
  svg.appendChild(p);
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

function formatTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function humanizeProposalError(raw) {
  const msg = String(raw || '').trim();
  if (!msg) return 'Не удалось выполнить действие.';
  const lower = msg.toLowerCase();
  if (lower.includes('revision mismatch') || lower.includes('conflict')) {
    return 'Доска изменилась на диске (несовпадение ревизии). Доска обновлена — проверьте изменения и при необходимости повторите действие.';
  }
  if (lower.includes('modified') || lower.includes('changed') || lower.includes('измен')) {
    return `Нельзя выполнить: файл изменился после предложения (${msg}).`;
  }
  if (lower.includes('already applied')) {
    return 'Это предложение уже было применено.';
  }
  if (lower.includes('starts') || lower.includes('line') || lower.includes('boundary')) {
    return `Исходный текст карточки изменился — границы разделов больше не совпадают (${msg}).`;
  }
  return msg;
}

export function createBoardChatController(deps) {
  const { api, toast, getBoardApi, onAgentMaybeEditedCard } = deps;
  const $ = (s) => document.querySelector(s);

  const dom = {
    widget: $('#board-chat'),
    floatWrap: $('#board-chat-float'),
    dockWrap: $('#board-chat-dock'),
    bubble: $('#board-chat-bubble'),
    dialogBtn: $('#board-dialog-btn'),
    unreadDot: $('#board-chat-unread'),
    spark: $('#bchat-spark'),
    status: $('#bchat-status'),
    notifyBtn: $('#bchat-notify'),
    newBtn: $('#bchat-new'),
    dockToggle: $('#bchat-dock-toggle'),
    closeBtn: $('#bchat-close'),
    harness: $('#bchat-harness'),
    model: $('#bchat-model'),
    harnessNote: $('#bchat-harness-note'),
    log: $('#bchat-log'),
    refs: $('#bchat-refs'),
    form: $('#bchat-form'),
    input: $('#bchat-input'),
    sendBtn: $('#bchat-send'),
  };

  // Populate static button icons.
  dom.spark.replaceChildren(icon('spark', 15));
  dom.newBtn.replaceChildren(icon('plus', 15));
  dom.closeBtn.replaceChildren(icon('close', 15));
  dom.sendBtn.replaceChildren(icon('send', 16));
  dom.dialogBtn.replaceChildren(icon('spark', 15), el('span', { text: 'Диалог' }), dom.unreadDot);

  // Per-board persistent in-memory state (survives switching canvas <-> reader <-> card-edit).
  const boards = new Map();
  let activePath = null;
  let sse = null;
  let sseChatId = null;
  let sseBoardPath = null;
  let harnessesLoaded = false;
  let usableHarnesses = [];
  const modelsCache = new Map(); // harness -> { models: string[], defaultModel: string }
  let modelReqId = 0;
  let modelsLoadingPromise = null;

  function getSavedHarness() {
    try {
      return localStorage.getItem('kupu.bchat.harness') || 'codex';
    } catch {
      return 'codex';
    }
  }
  function saveHarness(h) {
    try {
      localStorage.setItem('kupu.bchat.harness', h);
    } catch {}
  }
  function getSavedModel(h) {
    try {
      return localStorage.getItem('kupu.bchat.model.' + h) || '';
    } catch {
      return '';
    }
  }
  function saveModel(h, m) {
    try {
      if (m) localStorage.setItem('kupu.bchat.model.' + h, m);
      else localStorage.removeItem('kupu.bchat.model.' + h);
    } catch {}
  }

  function getBoardState(path) {
    if (!path) return null;
    if (!boards.has(path)) {
      boards.set(path, {
        path,
        place: 'closed',       // 'closed' | 'float' | 'dock'
        refs: [],
        entryKey: null,
        avoidId: null,
        anchor: null,          // world { x, y }
        draft: '',
        chatId: null,
        view: null,
        initialized: false,
        unread: false,
        sending: false,
        busyProposal: null,
        proposalChosen: {},    // { [proposalId]: { [itemId]: boolean } }
        proposalAnalyze: {},   // { [proposalId]: boolean }
        proposalUndo: {},      // { [proposalId]: { undo, created, skipped } }
        proposalUndone: {},    // { [proposalId]: boolean }
        proposalErrors: {},    // { [proposalId]: { text, canReask } }
        lastLogFp: '',
      });
    }
    return boards.get(path);
  }

  function current() {
    return getBoardState(activePath);
  }

  function boardApi() {
    return typeof getBoardApi === 'function' ? getBoardApi() : null;
  }

  function titleOf(id) {
    return boardApi()?.getCardTitle?.(id) || id;
  }

  function isViewBusy(view) {
    return !!view && (!view.can_send || view.status === 'running');
  }

  // ---------------------------------------------------------------------------
  // Harnesses & models
  // ---------------------------------------------------------------------------

  function updateHarnessNote() {
    const h = dom.harness.value;
    if (h === 'opencode') {
      dom.harnessNote.textContent = 'opencode: нет изоляции записи в папку доски — будьте внимательны';
      dom.harnessNote.hidden = false;
    } else if (h === 'coddy') {
      dom.harnessNote.textContent = 'coddy: правки в папке доски принимаются автоматически, есть доступ в сеть';
      dom.harnessNote.hidden = false;
    } else {
      dom.harnessNote.textContent = '';
      dom.harnessNote.hidden = true;
    }
  }

  async function populateModels(harness, preferred = '') {
    const req = ++modelReqId;
    const saved = preferred || getSavedModel(harness);
    dom.model.replaceChildren(el('option', { value: saved, text: saved || 'Загрузка моделей…' }));
    if (!harness) return;
    let entry = modelsCache.get(harness);
    if (!entry) {
      try {
        const res = await api.get('/api/harnesses/' + encodeURIComponent(harness) + '/models');
        const models = Array.isArray(res?.models) ? res.models : [];
        const defaultModel = typeof res?.default === 'string' && res.default ? res.default : (models[0] || '');
        entry = { models, defaultModel };
        modelsCache.set(harness, entry);
      } catch {
        entry = { models: [], defaultModel: '' };
      }
    }
    if (req !== modelReqId || dom.harness.value !== harness) return;
    const { models, defaultModel } = entry;
    dom.model.replaceChildren();
    for (const m of models) {
      dom.model.appendChild(el('option', { value: m, text: m }));
    }
    const chosen = saved || defaultModel || models[0] || '';
    if (chosen && !models.includes(chosen)) {
      dom.model.appendChild(el('option', { value: chosen, text: chosen }));
    }
    if (!dom.model.options.length) {
      dom.model.appendChild(el('option', { value: '', text: 'Нет моделей' }));
    }
    dom.model.value = chosen;
  }

  async function ensureHarnesses() {
    if (harnessesLoaded) {
      if (modelsLoadingPromise) await modelsLoadingPromise;
      return;
    }
    harnessesLoaded = true;
    try {
      const res = await api.get('/api/harnesses');
      usableHarnesses = (res?.harnesses || []).filter((h) => h.usable).map((h) => h.id);
    } catch {
      usableHarnesses = [];
    }
    if (!usableHarnesses.length) {
      dom.harness.replaceChildren(el('option', { value: '', text: 'Нет агента' }));
      dom.harness.disabled = true;
      dom.model.disabled = true;
      updateHarnessNote();
      return;
    }
    dom.harness.disabled = false;
    dom.model.disabled = false;
    dom.harness.replaceChildren(...usableHarnesses.map((id) => el('option', { value: id, text: id })));
    const wanted = getSavedHarness();
    dom.harness.value = usableHarnesses.includes(wanted)
      ? wanted
      : usableHarnesses.includes('codex')
        ? 'codex'
        : usableHarnesses[0];
    updateHarnessNote();
    modelsLoadingPromise = populateModels(dom.harness.value);
    await modelsLoadingPromise;
  }

  dom.harness.onchange = () => {
    const h = dom.harness.value;
    saveHarness(h);
    updateHarnessNote();
    modelsLoadingPromise = populateModels(h);
  };
  dom.model.onchange = () => {
    saveModel(dom.harness.value, dom.model.value);
  };

  // ---------------------------------------------------------------------------
  // Notifications (permission ONLY on explicit user click)
  // ---------------------------------------------------------------------------

  function notifSupported() {
    return typeof window !== 'undefined' && typeof window.Notification === 'function';
  }

  function notifPerm() {
    if (!notifSupported()) return 'unsupported';
    try {
      return window.Notification.permission || 'default';
    } catch {
      return 'unsupported';
    }
  }

  function paintNotifyButton() {
    const perm = notifPerm();
    const granted = perm === 'granted';
    dom.notifyBtn.replaceChildren(icon(granted ? 'bell' : 'bellOff', 15));
    const title =
      perm === 'granted'
        ? 'Системные уведомления включены'
        : perm === 'denied'
          ? 'Уведомления запрещены в браузере — ответ покажет облачко на доске'
          : perm === 'unsupported'
            ? 'Уведомления недоступны в этом браузере — ответ покажет облачко на доске'
            : 'Включить уведомления о готовом ответе';
    dom.notifyBtn.title = title;
    dom.notifyBtn.setAttribute('aria-label', title);
    dom.notifyBtn.classList.toggle('is-on', granted);
  }

  function showNotificationDialog() {
    const bApi = boardApi();
    if (!bApi?.openModal) return;
    const perm = notifPerm();

    const statusText =
      perm === 'granted'
        ? 'Разрешение выдано. Когда агент закончит ответ в закрытом окне или фоновой вкладке, придёт системное уведомление.'
        : perm === 'denied'
          ? 'Браузер запретил системные уведомления для этого адреса. Ответ агента по-прежнему покажет зелёное облачко на доске и точка на кнопке «Диалог».'
          : perm === 'unsupported'
            ? 'API системных уведомлений недоступен в этой среде. Ответ агента покажет зелёное облачко на доске и точка на кнопке «Диалог».'
            : 'Если вы закроете окно или перейдёте на другую вкладку, Kupu может прислать системное уведомление о готовом ответе. Без него останется облачко на доске.';

    const noteEl = el('p', { className: 'notice', id: 'notify-status-text', text: statusText });
    const row = el('div', { className: 'row' });

    if (perm === 'default') {
      const reqBtn = el('button', {
        type: 'button',
        className: 'primary',
        id: 'notify-request-btn',
        text: 'Разрешить уведомления',
        onclick: async () => {
          reqBtn.disabled = true;
          try {
            const res = await window.Notification.requestPermission();
            paintNotifyButton();
            if (res === 'granted') {
              noteEl.textContent = 'Системные уведомления включены. Теперь готовый ответ покажется даже при свёрнутой вкладке.';
              toast('Уведомления включены');
              bApi.closeModal();
            } else if (res === 'denied') {
              noteEl.textContent = 'Разрешение отклонено браузером. Ничего страшного — ответ агента покажет облачко на доске.';
              toast('Уведомления отключены — остаётся облачко на доске');
              reqBtn.remove();
            } else {
              noteEl.textContent = 'Запрос закрыт без ответа. Уведомления не включены — остаётся облачко на доске.';
              reqBtn.disabled = false;
            }
          } catch {
            paintNotifyButton();
            noteEl.textContent = 'Не удалось запросить разрешение в этом браузере. Ответ агента покажет облачко на доске.';
            reqBtn.remove();
          }
        },
      });
      row.append(el('button', { type: 'button', 'data-cancel': true, text: 'Оставить только облачко' }), reqBtn);
    } else {
      row.append(el('button', { type: 'button', className: 'primary', 'data-cancel': true, text: 'Понятно' }));
    }

    bApi.openModal(
      [
        el('div', { className: 'eyebrow', text: 'Диалог доски' }),
        el('h2', { id: 'board-modal-heading', text: 'Системные уведомления' }),
        noteEl,
        row,
      ],
      perm === 'default' ? '#notify-request-btn' : null,
    );
  }

  function fireSystemNotification(boardPath, previewText) {
    if (notifPerm() !== 'granted') return;
    try {
      const body = String(previewText || 'Агент закончил ответ.').replace(/\s+/g, ' ').trim().slice(0, 140);
      const n = new window.Notification('Kupu · Ответ готов', { body });
      n.onclick = () => {
        try {
          window.focus();
        } catch {}
        if (activePath === boardPath) reopenFromBubble();
        n.close();
      };
    } catch {}
  }

  dom.notifyBtn.onclick = () => showNotificationDialog();
  paintNotifyButton();

  // ---------------------------------------------------------------------------
  // SSE lifecycle (kept alive while chat is closed to a bubble)
  // ---------------------------------------------------------------------------

  function closeSse() {
    if (sse) {
      sse.close();
      sse = null;
    }
    sseChatId = null;
    sseBoardPath = null;
  }

  function connectSse(boardPath, chatId) {
    if (!boardPath || !chatId) return;
    if (sse && sseChatId === chatId && sseBoardPath === boardPath) return;
    closeSse();
    sseChatId = chatId;
    sseBoardPath = boardPath;

    const es = new EventSource('/api/chats/' + encodeURIComponent(chatId) + '/events');
    sse = es;
    es.addEventListener('chat', (e) => {
      if (sse !== es) return;
      let nextView;
      try {
        nextView = JSON.parse(e.data);
      } catch {
        return;
      }
      const st = getBoardState(boardPath);
      if (!st || (st.chatId && st.chatId !== chatId)) return;

      const prevView = st.view;
      const prevBusy = isViewBusy(prevView);
      const prevAgentTurns = (prevView?.turns || []).filter((t) => t.role === 'agent').length;
      const nextAgentTurns = (nextView.turns || []).filter((t) => t.role === 'agent').length;
      const nextBusy = isViewBusy(nextView);

      st.chatId = nextView.id || chatId;
      st.view = nextView;

      // Sync harness/model pickers on first snapshot if user hasn't picked a different one.
      if (!prevView && nextView.harness && usableHarnesses.includes(nextView.harness) && activePath === boardPath) {
        if (dom.harness.value !== nextView.harness) {
          dom.harness.value = nextView.harness;
          updateHarnessNote();
          populateModels(nextView.harness, nextView.model || '');
        }
      }

      const turnFinished = (prevBusy && !nextBusy) || nextAgentTurns > prevAgentTurns;
      if (turnFinished) {
        const closedOrHidden = st.place === 'closed' || document.hidden;
        if (closedOrHidden && nextAgentTurns > 0) {
          st.unread = true;
          const lastAgent = [...(nextView.turns || [])].reverse().find((t) => t.role === 'agent');
          fireSystemNotification(boardPath, stripProposalBlock(lastAgent?.text || 'Ответ готов'));
        }
        // Refresh board snapshot (and open card editor) immediately in case the agent edited cards/*.md.
        if (activePath === boardPath) {
          boardApi()?.refreshFromServer?.().catch(() => {});
          if (typeof onAgentMaybeEditedCard === 'function') onAgentMaybeEditedCard();
        }
      }

      if (activePath === boardPath) {
        renderAll();
      }
    });

    es.onerror = () => {
      if (sse !== es) return;
      if (activePath === boardPath) renderStatus();
    };
  }

  async function loadBoardChatFromServer(boardPath) {
    const st = getBoardState(boardPath);
    if (!st) return;
    try {
      const res = await api.get('/api/board/chat?path=' + encodeURIComponent(boardPath));
      if (activePath !== boardPath) return;
      st.initialized = true;
      if (res?.chat) {
        st.chatId = res.chat.id;
        st.view = res.chat;
        connectSse(boardPath, res.chat.id);
      } else {
        if (sseBoardPath === boardPath) closeSse();
        st.chatId = null;
        st.view = null;
      }
      renderAll();
    } catch {
      st.initialized = true;
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering: status, header, bubble, refs, log, proposals
  // ---------------------------------------------------------------------------

  function paintIndicators() {
    const st = current();
    const bApi = boardApi();
    const mode = bApi?.getMode?.() || 'doc';
    const inBoardSpace = mode === 'board' || mode === 'read' || mode === 'card-edit';

    dom.dialogBtn.hidden = !inBoardSpace || !activePath;
    if (!inBoardSpace || !st) {
      dom.unreadDot.hidden = true;
      dom.bubble.hidden = true;
      return;
    }

    const busy = isViewBusy(st.view);
    const queuedCount = st.view?.queued?.length || 0;
    const isOpen = st.place !== 'closed';
    dom.dialogBtn.setAttribute('aria-expanded', String(isOpen));
    dom.unreadDot.hidden = !(st.unread || (busy && !isOpen));

    // Bubble is shown on the canvas when the dialog is closed AND there is
    // active work, unread reply, or an existing dialogue on this board.
    const hasHistory = !!(st.view && ((st.view.turns?.length || 0) > 0 || queuedCount > 0 || busy));
    const showBubble = mode === 'board' && !isOpen && (busy || st.unread || hasHistory);
    dom.bubble.hidden = !showBubble;
    if (showBubble) {
      dom.bubble.className = 'panel' + (busy ? ' working' : st.unread ? ' ready' : '');
      const label = busy
        ? queuedCount > 0
          ? `Думает · в очереди ${queuedCount}`
          : 'Думает…'
        : st.unread
          ? 'Ответ готов'
          : 'Диалог';
      dom.bubble.replaceChildren(el('span', { className: 'status-dot' }), el('span', { text: label }));
      dom.bubble.setAttribute('aria-label', `${label} — открыть диалог доски`);
      positionBubble();
    }
  }

  function renderStatus() {
    const st = current();
    if (!st) return;
    const busy = isViewBusy(st.view);
    const queuedCount = st.view?.queued?.length || 0;
    dom.status.className = 'bchat-status' + (busy ? ' working' : st.unread ? ' ready' : '');
    if (busy) {
      const txt = queuedCount > 0 ? `думает · в очереди ${queuedCount}` : 'думает…';
      dom.status.replaceChildren(el('span', { className: 'status-dot' }), el('span', { text: txt }));
    } else if (st.view?.status === 'stale') {
      dom.status.textContent = 'предыдущий ответ прерван — можно спросить снова';
    } else if (st.view?.error) {
      dom.status.textContent = 'ошибка ответа';
    } else {
      dom.status.textContent = '';
    }
  }

  function paintDockButton() {
    const st = current();
    const mode = boardApi()?.getMode?.() || 'doc';
    const forcedDock = mode === 'read' || mode === 'card-edit';
    dom.dockToggle.hidden = forcedDock;
    if (!st || forcedDock) return;
    const docked = st.place === 'dock';
    dom.dockToggle.replaceChildren(icon(docked ? 'undock' : 'dock', 15));
    const label = docked ? 'Вернуть окном на доску' : 'Развернуть в панель';
    dom.dockToggle.title = label;
    dom.dockToggle.setAttribute('aria-label', label);
  }

  function syncRefHighlights() {
    const st = current();
    const bApi = boardApi();
    if (!bApi?.paintRefCards) return;
    if (!st || st.place === 'closed') {
      bApi.paintRefCards([]);
      return;
    }
    bApi.paintRefCards(refCardIds(st.refs));
  }

  function openAddRefMenu(anchorBtn) {
    const st = current();
    const bApi = boardApi();
    if (!st || !bApi?.showContextMenu) return;
    const board = bApi.getBoard?.();
    if (!board) return;

    const existingKeys = new Set(st.refs.map(refKey));
    const items = [];

    if (!existingKeys.has('document')) {
      items.push({
        icon: 'file',
        label: 'Сплошной текст (весь документ)',
        onSelect: () => addContextRef({ type: 'document' }),
      });
    }

    const spineIds = board.spine || [];
    const otherIds = Object.keys(board.cards || {}).filter((id) => !spineIds.includes(id));
    const allIds = [...spineIds, ...otherIds];

    if (allIds.length) {
      items.push({ heading: 'Карточки доски' });
      for (const id of allIds) {
        if (existingKeys.has(`card|${id}`)) continue;
        items.push({
          icon: 'card',
          label: titleOf(id),
          onSelect: () => addContextRef({ type: 'card', id }),
        });
      }
    }

    if (items.length <= 1 && items[0]?.heading) {
      toast('Все карточки уже добавлены в контекст');
      return;
    }
    const r = anchorBtn.getBoundingClientRect();
    bApi.showContextMenu(r.left, r.bottom + 4, items);
  }

  function renderRefs() {
    const st = current();
    if (!st) return;
    const frag = document.createDocumentFragment();

    if (!st.refs.length) {
      frag.appendChild(el('span', { className: 'bchat-refs-label', text: 'Контекст: вся доска' }));
      dom.input.placeholder = 'Спросить по всей доске…';
    } else {
      st.refs.forEach((ref, idx) => {
        const label = refLabel(ref, titleOf);
        const chipTitle = ref.type === 'excerpt' ? `${label}: «${ref.text}»` : label;
        const chip = el(
          'button',
          {
            type: 'button',
            className: 'ref-chip',
            title: `${chipTitle} — нажмите, чтобы убрать`,
            'aria-label': `Убрать из контекста: ${label}`,
            onclick: () => {
              const removedKey = refKey(st.refs[idx]);
              st.refs = removeRefAt(st.refs, idx);
              if (st.entryKey === removedKey) st.entryKey = null;
              renderRefs();
              renderLog();
              syncRefHighlights();
            },
          },
          icon(ref.type === 'excerpt' ? 'quote' : ref.type === 'document' ? 'file' : 'card', 12),
          el('span', { text: label }),
          icon('close', 11),
        );
        frag.appendChild(chip);
      });
      dom.input.placeholder = 'Написать агенту…';
    }

    const addBtn = el(
      'button',
      {
        type: 'button',
        className: 'ref-chip',
        id: 'bchat-add-ref',
        title: 'Добавить карточку или весь текст в контекст',
        onclick: (e) => openAddRefMenu(e.currentTarget),
      },
      icon('plus', 11),
      el('span', { text: 'Добавить' }),
    );
    frag.appendChild(addBtn);

    dom.refs.replaceChildren(frag);
  }

  function buildProposalElement(proposal, st) {
    const bApi = boardApi();
    const board = bApi?.getBoard?.();
    const pId = proposal.id;
    const box = el('div', { className: 'proposal', dataset: { proposalId: pId, state: proposal.state } });
    box.appendChild(el('div', { className: 'proposal-head' }, icon('spark', 14), el('span', { text: proposal.title || 'Предложение доски' })));

    if (proposal.state === 'invalid') {
      box.appendChild(
        el('div', {
          className: 'proposal-notice err',
          text: proposal.error ? `Не удалось разобрать предложение: ${proposal.error}` : 'Предложение повреждено и не может быть применено.',
        }),
      );
      box.appendChild(
        el(
          'div',
          { className: 'proposal-actions' },
          el('button', {
            type: 'button',
            text: 'Запросить снова',
            onclick: () => sendQuestion('Верни исправленное предложение для доски в корректном формате kupu-board.'),
          }),
        ),
      );
      return box;
    }

    if (proposal.state === 'applied') {
      const undone = !!st.proposalUndone[pId];
      const undoInfo = st.proposalUndo[pId];
      const errInfo = st.proposalErrors[pId];

      const summaryList = el('div', { className: 'proposal-applied-list' });
      const skippedSet = new Set(undoInfo?.skipped || []);
      for (const item of proposal.items || []) {
        const desc = describeProposalItem(item, proposal, titleOf);
        const wasSkipped = skippedSet.has(item.id);
        const row = el(
          'div',
          { className: 'proposal-item is-disabled' },
          el(
            'div',
            { className: 'proposal-item-body' },
            el(
              'div',
              { className: 'proposal-item-title' },
              el('span', { text: desc.title }),
              wasSkipped ? el('span', { className: 'proposal-origin', text: 'пропущено' }) : null,
              desc.origin
                ? el('span', { className: 'proposal-origin' + (desc.origin === 'нашёл агент' ? ' found' : ''), text: desc.origin })
                : null,
            ),
            desc.subtitle ? el('span', { className: 'proposal-item-sub', text: desc.subtitle }) : null,
          ),
        );
        summaryList.appendChild(row);
      }
      box.appendChild(summaryList);

      box.appendChild(
        el('div', {
          className: 'proposal-notice',
          text: undone
            ? 'Изменения отменены. Созданные файлы перенесены в .trash/.'
            : 'Применено на доску.',
        }),
      );

      if (errInfo) {
        box.appendChild(el('div', { className: 'proposal-notice warn', text: errInfo.text }));
      }

      const actions = el('div', { className: 'proposal-actions' });
      const createdIds = undoInfo?.created ? Object.values(undoInfo.created) : [];
      if (!undone && createdIds.length) {
        actions.appendChild(
          el(
            'button',
            {
              type: 'button',
              onclick: () => {
                bApi?.highlightBorn?.(createdIds);
                if (bApi?.getMode?.() === 'board') bApi.focusCard?.(createdIds[0]);
              },
            },
            icon('eye', 13),
            el('span', { text: 'Показать на доске' }),
          ),
        );
      }
      if (!undone && undoInfo?.undo) {
        const undoBtn = el(
          'button',
          {
            type: 'button',
            className: 'proposal-undo-btn',
            disabled: st.busyProposal === pId,
            onclick: () => undoProposal(pId),
          },
          icon('undo', 13),
          el('span', { text: st.busyProposal === pId ? 'Откатываю…' : 'Вернуть' }),
        );
        actions.appendChild(undoBtn);
      }
      if (actions.childNodes.length) box.appendChild(actions);
      return box;
    }

    // state === 'proposed'
    if (!st.proposalChosen[pId]) st.proposalChosen[pId] = {};
    const chosenMap = st.proposalChosen[pId];
    const eff = proposalEffectiveState(proposal, chosenMap, board);
    if (!Object.hasOwn(st.proposalAnalyze, pId)) {
      st.proposalAnalyze[pId] = eff.analyzableCount > 0;
    }

    for (const item of proposal.items || []) {
      const desc = describeProposalItem(item, proposal, titleOf);
      const isDisabled = eff.disabled.has(item.id);
      const isChecked = eff.effectiveChecked.has(item.id);

      const cb = el('input', { type: 'checkbox', disabled: isDisabled });
      cb.checked = isChecked;
      cb.onchange = () => {
        chosenMap[item.id] = cb.checked;
        st.lastLogFp = '';
        renderLog();
      };

      const titleRow = el('div', { className: 'proposal-item-title' }, el('span', { text: desc.title }));
      if (desc.origin) {
        titleRow.appendChild(
          el('span', {
            className: 'proposal-origin' + (desc.origin === 'нашёл агент' ? ' found' : ''),
            text: desc.origin,
          }),
        );
      }

      const row = el(
        'label',
        { className: 'proposal-item' + (isDisabled ? ' is-disabled' : ''), dataset: { itemId: item.id } },
        cb,
        el(
          'div',
          { className: 'proposal-item-body' },
          titleRow,
          desc.subtitle ? el('span', { className: 'proposal-item-sub', text: desc.subtitle }) : null,
        ),
      );
      box.appendChild(row);
    }

    if (eff.analyzableCount > 0) {
      const anCb = el('input', { type: 'checkbox' });
      anCb.checked = !!st.proposalAnalyze[pId];
      anCb.onchange = () => {
        st.proposalAnalyze[pId] = anCb.checked;
      };
      box.appendChild(
        el(
          'label',
          { className: 'proposal-analyze-row' },
          anCb,
          el('span', { text: `Сразу разобрать источники (${eff.analyzableCount})` }),
        ),
      );
    }

    const errInfo = st.proposalErrors[pId];
    if (errInfo) {
      box.appendChild(el('div', { className: 'proposal-notice warn', text: errInfo.text }));
    }

    const applyLabel =
      st.busyProposal === pId
        ? 'Применяю…'
        : eff.selectedCount === (proposal.items?.length || 0)
          ? 'Применить'
          : `Применить (${eff.selectedCount} из ${proposal.items?.length || 0})`;

    const actions = el('div', { className: 'proposal-actions' });
    if (errInfo?.canReask) {
      actions.appendChild(
        el('button', {
          type: 'button',
          text: 'Запросить снова',
          onclick: () => sendQuestion('Исходный текст изменился — перестрой предложение для текущей версии доски.'),
        }),
      );
    }
    actions.appendChild(
      el('button', {
        type: 'button',
        className: 'primary proposal-apply-btn',
        disabled: eff.selectedCount === 0 || st.busyProposal === pId,
        text: applyLabel,
        onclick: () => applyProposal(proposal),
      }),
    );
    box.appendChild(actions);

    return box;
  }

  function renderLog() {
    const st = current();
    if (!st) return;
    const view = st.view;
    const turns = view?.turns || [];
    const queued = view?.queued || [];
    const proposals = view?.proposals || [];
    const busy = isViewBusy(view);

    const scrollTop = dom.log.scrollTop;
    const follow = dom.log.scrollHeight - scrollTop - dom.log.clientHeight < 36;
    const frag = document.createDocumentFragment();

    if (!turns.length && !queued.length && !busy) {
      const bApi = boardApi();
      const prompts = quickPromptsForContext(st.refs, bApi?.getBoard?.(), bApi?.getAnalyses?.());
      const emptyBox = el(
        'div',
        { className: 'bchat-empty' },
        el('h3', { text: 'Спросить агента о доске' }),
        el('p', {
          text: st.refs.length
            ? 'Агент получит выбранный контекст и карту доски. Правки карточек применяются к файлам, а структурные изменения приходят предложением с выбором пунктов.'
            : 'Сейчас контекст — вся доска. Можно добавить конкретную карточку, выделить фрагмент текста или перетащить карточку прямо сюда.',
        }),
        el(
          'div',
          { className: 'quick-list' },
          ...prompts.map((p) =>
            el('button', {
              type: 'button',
              className: 'quick-btn',
              text: p,
              onclick: () => sendQuestion(p),
            }),
          ),
        ),
      );
      frag.appendChild(emptyBox);
    } else {
      let proposalIdx = 0;
      for (const turn of turns) {
        if (turn.role === 'human') {
          const box = el('div', { className: 'bturn role-human' });
          if (Array.isArray(turn.refs) && turn.refs.length) {
            const labels = turn.refs.map((r) => refLabel(r, titleOf)).filter(Boolean);
            if (labels.length) {
              box.appendChild(el('span', { className: 'bturn-refs', text: labels.join(' · ') }));
            }
          }
          // Always render structured `turn.question`, never the composed prompt in `turn.text`.
          const qText = typeof turn.question === 'string' && turn.question.trim() ? turn.question : turn.text;
          box.appendChild(el('p', { className: 'bturn-q', text: qText }));
          frag.appendChild(box);
        } else {
          const box = el('div', { className: 'bturn role-agent' });
          const who = el(
            'div',
            { className: 'bturn-who' },
            icon('spark', 13),
            el('span', { text: [turn.harness || view?.harness || 'агент', turn.model].filter(Boolean).join(' · ') }),
            turn.ts ? el('small', { text: formatTime(turn.ts) }) : null,
          );
          box.appendChild(who);
          const cleanText = stripProposalBlock(turn.text);
          if (cleanText) {
            const body = el('div', { className: 'bturn-body md' });
            body.innerHTML = window.MD.render(cleanText);
            box.appendChild(body);
          }
          if (turn.text && turn.text.includes('```kupu-board') && proposalIdx < proposals.length) {
            box.appendChild(buildProposalElement(proposals[proposalIdx++], st));
          }
          frag.appendChild(box);
        }
      }

      // Defensive fallback for any proposal not paired with a fenced block in turn.text.
      while (proposalIdx < proposals.length) {
        const wrap = el('div', { className: 'bturn role-agent' });
        wrap.appendChild(buildProposalElement(proposals[proposalIdx++], st));
        frag.appendChild(wrap);
      }

      if (view?.error) {
        frag.appendChild(el('div', { className: 'bturn' }, el('div', { className: 'bturn-err', text: view.error })));
      }

      if (busy) {
        frag.appendChild(
          el(
            'div',
            { className: 'bchat-thinking working' },
            el('span', { className: 'status-dot' }),
            el('span', { text: 'Агент читает доску и готовит ответ…' }),
          ),
        );
      }

      for (const q of queued) {
        const qBox = el('div', { className: 'bturn role-human queued', dataset: { queuedId: q.id } });
        const refParts = (q.refs || []).map((r) => refLabel(r, titleOf)).filter(Boolean);
        qBox.appendChild(
          el('span', {
            className: 'bturn-refs',
            text: ['В очереди', ...refParts].join(' · '),
          }),
        );
        qBox.appendChild(el('p', { className: 'bturn-q', text: q.question }));
        qBox.appendChild(
          el('button', {
            type: 'button',
            className: 'link-btn',
            text: 'Убрать из очереди',
            onclick: () => cancelQueued(q.id),
          }),
        );
        frag.appendChild(qBox);
      }
    }

    dom.log.replaceChildren(frag);
    dom.log.scrollTop = follow ? dom.log.scrollHeight : scrollTop;
  }

  function renderAll() {
    paintIndicators();
    renderStatus();
    paintDockButton();
    renderRefs();
    renderLog();
    syncRefHighlights();
  }

  // ---------------------------------------------------------------------------
  // Placement (floating pinned to board world coords vs docked inspector)
  // ---------------------------------------------------------------------------

  function positionBubble() {
    const st = current();
    const bApi = boardApi();
    if (!st || dom.bubble.hidden || !bApi?.getPlaneRect) return;
    const plane = bApi.getPlaneRect();
    if (!plane || plane.width <= 0) return;
    let local = { x: plane.width - (dom.bubble.offsetWidth || 130) - 16, y: 66 };
    if (st.anchor && bApi.toScreen) {
      const s = bApi.toScreen(st.anchor.x, st.anchor.y);
      local = { x: s.x - plane.left, y: s.y - plane.top };
    }
    const pos = placeBubble(
      local,
      { width: dom.bubble.offsetWidth || 130, height: dom.bubble.offsetHeight || 34 },
      { width: plane.width, height: plane.height },
      12,
    );
    dom.bubble.style.left = `${pos.left}px`;
    dom.bubble.style.top = `${pos.top}px`;
  }

  function positionFloating({ allowPan = false } = {}) {
    const st = current();
    const bApi = boardApi();
    if (!st || st.place !== 'float' || dom.floatWrap.hidden || !bApi?.getPlaneRect) return;
    const stage = bApi.getPlaneRect();
    if (!stage || stage.width <= 0) return;

    const chatSize = {
      width: dom.floatWrap.offsetWidth || 404,
      height: dom.floatWrap.offsetHeight || 438,
    };

    const avoidRect = st.avoidId ? bApi.getCardScreenRect?.(st.avoidId) : null;
    const refIdSet = new Set(refCardIds(st.refs));
    const allIds = Object.keys(bApi.getBoard?.()?.cards || {}).filter((id) => id !== st.avoidId);
    // Prefer avoiding referenced cards AND other nearby cards when free space exists.
    const refRects = [
      ...[...refIdSet].filter((id) => id !== st.avoidId),
      ...allIds.filter((id) => !refIdSet.has(id)),
    ]
      .map((id) => bApi.getCardScreenRect?.(id))
      .filter(Boolean);

    let anchorScreen = null;
    if (st.anchor && bApi.toScreen) {
      anchorScreen = bApi.toScreen(st.anchor.x, st.anchor.y);
    }

    const placed = placeFloatingChat(anchorScreen, avoidRect, refRects, chatSize, stage, 8);
    dom.floatWrap.style.left = `${placed.left}px`;
    dom.floatWrap.style.top = `${placed.top}px`;

    if (placed.needsPan && allowPan && st.avoidId && bApi.panCardAboveChat) {
      bApi.panCardAboveChat(st.avoidId, placed.top);
      // Re-run once without panning so coordinates stay exact after camera shift.
      const nextAvoid = bApi.getCardScreenRect?.(st.avoidId);
      const nextAnchor = st.anchor && bApi.toScreen ? bApi.toScreen(st.anchor.x, st.anchor.y) : null;
      const settled = placeFloatingChat(nextAnchor, nextAvoid, refRects, chatSize, stage, 8);
      dom.floatWrap.style.left = `${settled.left}px`;
      dom.floatWrap.style.top = `${settled.top}px`;
    }
  }

  function mountWidget() {
    const st = current();
    const mode = boardApi()?.getMode?.() || 'doc';
    const inBoardSpace = mode === 'board' || mode === 'read' || mode === 'card-edit';

    if (!st || !inBoardSpace || st.place === 'closed') {
      dom.widget.hidden = true;
      dom.floatWrap.hidden = true;
      dom.dockWrap.hidden = true;
      paintIndicators();
      syncRefHighlights();
      return;
    }

    // In reader or card-edit, always present docked so the text/editor stays clear.
    const wasHidden = dom.widget.hidden;
    const effectivePlace = mode === 'board' ? st.place : 'dock';
    const target = effectivePlace === 'dock' ? dom.dockWrap : dom.floatWrap;
    if (dom.widget.parentElement !== target) {
      target.appendChild(dom.widget);
    }

    dom.widget.hidden = false;
    dom.floatWrap.hidden = effectivePlace !== 'float';
    dom.dockWrap.hidden = effectivePlace !== 'dock';
    st.unread = false;

    renderAll();
    if (wasHidden) {
      requestAnimationFrame(() => {
        dom.log.scrollTop = dom.log.scrollHeight;
      });
    }
    if (effectivePlace === 'float') {
      positionFloating({ allowPan: true });
    }
  }

  // ---------------------------------------------------------------------------
  // Actions: send, cancel queued, new chat, apply proposal, server undo
  // ---------------------------------------------------------------------------

  async function sendQuestion(explicitText = null) {
    const st = current();
    if (!st || !activePath) return;
    const question = (explicitText !== null ? explicitText : dom.input.value).trim();
    if (!question) return;
    if (st.sending) return;

    await ensureHarnesses();
    const harness = dom.harness.value || undefined;
    const model = dom.model.value || undefined;
    const refs = st.refs.map(toApiRef).filter(Boolean);
    const targetPath = activePath;
    const prevDraft = dom.input.value;

    st.sending = true;
    dom.sendBtn.disabled = true;
    if (explicitText === null) {
      dom.input.value = '';
      st.draft = '';
    }

    try {
      const payload = { path: targetPath, question, refs };
      if (harness) payload.harness = harness;
      if (model) payload.model = model;

      const res = await api.post('/api/board/chat/send', payload);
      if (res?.id) {
        st.chatId = res.id;
        connectSse(targetPath, res.id);
      }
      if (res?.queued) {
        toast('Вопрос поставлен в очередь');
      }
      // Pull fresh state right away so queued/running turn is visible before SSE delivers.
      await loadBoardChatFromServer(targetPath);
    } catch (e) {
      if (explicitText === null) {
        dom.input.value = prevDraft;
        st.draft = prevDraft;
      }
      toast(e.message, true);
    } finally {
      st.sending = false;
      dom.sendBtn.disabled = false;
    }
  }

  async function cancelQueued(queuedId) {
    const st = current();
    if (!st || !activePath || !queuedId) return;
    const targetPath = activePath;
    try {
      const res = await api.del(
        '/api/board/chat/queued?path=' +
          encodeURIComponent(targetPath) +
          '&id=' +
          encodeURIComponent(queuedId),
      );
      if (res?.removed) toast('Вопрос убран из очереди');
      await loadBoardChatFromServer(targetPath);
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function startNewDialogue() {
    const st = current();
    if (!st || !activePath) return;
    const targetPath = activePath;
    try {
      await api.post('/api/board/chat/new', { path: targetPath });
      if (sseBoardPath === targetPath) closeSse();
      st.chatId = null;
      st.view = null;
      st.unread = false;
      st.proposalChosen = {};
      st.proposalAnalyze = {};
      st.proposalUndo = {};
      st.proposalUndone = {};
      st.proposalErrors = {};
      renderAll();
      toast('Новый диалог');
      dom.input.focus();
    } catch (e) {
      toast(e.message, true);
    }
  }

  async function applyProposal(proposal) {
    const st = current();
    const bApi = boardApi();
    if (!st || !activePath || !bApi) return;
    const pId = proposal.id;
    const targetPath = activePath;
    const chosenMap = st.proposalChosen[pId] || {};
    const eff = proposalEffectiveState(proposal, chosenMap, bApi.getBoard?.());
    if (eff.selectedCount === 0) return;

    const shouldAnalyze = !!st.proposalAnalyze[pId] && eff.analyzableCount > 0;
    st.busyProposal = pId;
    delete st.proposalErrors[pId];
    renderLog();

    try {
      const expectRev = bApi.getRev?.();
      const res = await api.post('/api/board/chat/apply', {
        path: targetPath,
        proposal: pId,
        skip: eff.skipIds,
        expect_rev: String(expectRev || ''),
      });
      if (activePath !== targetPath) return;

      st.proposalUndo[pId] = { undo: res.undo, created: res.created || {}, skipped: eff.skipIds };
      st.proposalUndone[pId] = false;
      delete st.proposalErrors[pId];

      await bApi.refreshFromServer?.();
      await loadBoardChatFromServer(targetPath);

      const createdIds = Object.values(res.created || {});
      if (createdIds.length) {
        bApi.highlightBorn?.(createdIds);
      }

      if (shouldAnalyze) {
        const pairs = resolveCreatedPairsForAnalysis(proposal, eff.skipIds, res.created, bApi.getBoard?.());
        if (pairs.length) {
          bApi.triggerAnalyses?.(pairs);
        }
      }
      toast(createdIds.length ? `Применено · создано карточек: ${createdIds.length}` : 'Предложение применено');
    } catch (e) {
      const text = humanizeProposalError(e.message);
      const isRev = e.status === 409 || /revision mismatch|conflict/i.test(e.message || '');
      if (isRev) {
        await bApi.refreshFromServer?.().catch(() => {});
      }
      st.proposalErrors[pId] = {
        text,
        canReask: !isRev,
      };
      toast(text, true);
    } finally {
      st.busyProposal = null;
      renderAll();
    }
  }

  async function undoProposal(proposalId) {
    const st = current();
    const bApi = boardApi();
    if (!st || !activePath || !bApi) return;
    const undoInfo = st.proposalUndo[proposalId];
    if (!undoInfo?.undo) return;
    const targetPath = activePath;

    st.busyProposal = proposalId;
    delete st.proposalErrors[proposalId];
    renderLog();

    try {
      const expectRev = bApi.getRev?.();
      await api.post('/api/board/undo', {
        path: targetPath,
        undo: undoInfo.undo,
        expect_rev: String(expectRev || ''),
      });
      if (activePath !== targetPath) return;
      st.proposalUndone[proposalId] = true;
      delete st.proposalErrors[proposalId];
      await bApi.refreshFromServer?.();
      bApi.highlightBorn?.([]);
      toast('Изменения отменены · файлы перенесены в .trash/');
    } catch (e) {
      const text = humanizeProposalError(e.message);
      st.proposalErrors[proposalId] = { text, canReask: false };
      toast(text, true);
    } finally {
      st.busyProposal = null;
      renderAll();
    }
  }

  // ---------------------------------------------------------------------------
  // Event handlers
  // ---------------------------------------------------------------------------

  dom.form.onsubmit = (e) => {
    e.preventDefault();
    sendQuestion();
  };
  dom.input.addEventListener('input', () => {
    const st = current();
    if (st) st.draft = dom.input.value;
  });
  dom.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendQuestion();
    } else if (e.key === 'Escape' && !e.isComposing) {
      const st = current();
      if (st?.place === 'float') {
        e.preventDefault();
        closeToBubble();
      }
    }
  });

  dom.newBtn.onclick = () => startNewDialogue();
  dom.dockToggle.onclick = () => {
    const st = current();
    if (!st) return;
    st.place = st.place === 'dock' ? 'float' : 'dock';
    mountWidget();
    dom.input.focus();
  };

  function closeToBubble() {
    const st = current();
    if (!st) return;
    st.place = 'closed';
    mountWidget();
    if (!dom.bubble.hidden) dom.bubble.focus({ preventScroll: true });
    else if (!dom.dialogBtn.hidden) dom.dialogBtn.focus({ preventScroll: true });
  }

  function reopenFromBubble() {
    const st = current();
    if (!st) return;
    const mode = boardApi()?.getMode?.() || 'board';
    st.place = mode === 'board' ? 'float' : 'dock';
    st.unread = false;
    mountWidget();
    dom.input.focus();
  }

  dom.closeBtn.onclick = () => closeToBubble();
  dom.bubble.onclick = () => reopenFromBubble();

  dom.dialogBtn.onclick = () => {
    const st = current();
    if (!st) return;
    if (st.place !== 'closed') {
      closeToBubble();
    } else {
      const mode = boardApi()?.getMode?.() || 'board';
      st.place = mode === 'board' ? 'float' : 'dock';
      if (!st.anchor && mode === 'board') {
        const bApi = boardApi();
        const plane = bApi?.getPlaneRect?.();
        if (plane && bApi?.toWorld) {
          st.anchor = bApi.toWorld(plane.left + plane.width - 420, plane.top + 84);
        }
      }
      mountWidget();
      dom.input.focus();
    }
  };

  window.addEventListener('resize', () => {
    const st = current();
    if (!st) return;
    if (st.place === 'float') positionFloating({ allowPan: false });
    if (!dom.bubble.hidden) positionBubble();
  });

  // ---------------------------------------------------------------------------
  // Public API for canvas.js & editor.js
  // ---------------------------------------------------------------------------

  async function setActiveBoard(boardPath) {
    if (activePath === boardPath) {
      paintIndicators();
      return;
    }
    if (sseBoardPath && sseBoardPath !== boardPath) {
      closeSse();
    }
    activePath = boardPath || null;
    if (!activePath) {
      dom.widget.hidden = true;
      dom.floatWrap.hidden = true;
      dom.dockWrap.hidden = true;
      dom.bubble.hidden = true;
      dom.dialogBtn.hidden = true;
      return;
    }
    await ensureHarnesses();
    const st = getBoardState(activePath);
    dom.input.value = st.draft || '';
    mountWidget();
    await loadBoardChatFromServer(activePath);
  }

  function detachBoard() {
    closeSse();
    activePath = null;
    dom.widget.hidden = true;
    dom.floatWrap.hidden = true;
    dom.dockWrap.hidden = true;
    dom.bubble.hidden = true;
    dom.dialogBtn.hidden = true;
    dom.unreadDot.hidden = true;
  }

  function onBoardModeChange(mode) {
    const st = current();
    if (!st) {
      paintIndicators();
      return;
    }
    if (mode === 'doc') {
      detachBoard();
      return;
    }
    // Keep same dialogue open when moving between canvas, reader, and card editor.
    mountWidget();
  }

  function onBoardTransform() {
    const st = current();
    if (!st) return;
    if (st.place === 'float') positionFloating({ allowPan: false });
    if (!dom.bubble.hidden) positionBubble();
  }

  function openForCard(cardId, { worldAnchor = null, place = null } = {}) {
    const st = current();
    if (!st) return;
    const ref = { type: 'card', id: cardId };
    st.refs = replaceEntryRef(st.refs, st.entryKey, ref);
    st.entryKey = refKey(ref);
    st.avoidId = cardId;
    if (worldAnchor) {
      st.anchor = { x: worldAnchor.x, y: worldAnchor.y };
    } else {
      const bApi = boardApi();
      const rect = bApi?.getCardWorldRect?.(cardId);
      if (rect) st.anchor = { x: rect.x + rect.w + 14, y: rect.y };
    }
    const mode = boardApi()?.getMode?.() || 'board';
    if (place) st.place = place;
    else if (st.place === 'closed') st.place = mode === 'board' ? 'float' : 'dock';
    mountWidget();
    dom.input.focus();
  }

  function openAtPoint(worldPoint) {
    const st = current();
    if (!st) return;
    st.avoidId = null;
    st.anchor = worldPoint ? { x: worldPoint.x, y: worldPoint.y } : st.anchor;
    if (st.place === 'closed') st.place = 'float';
    mountWidget();
    dom.input.focus();
  }

  function openForAnalysis(cardId, sectionId) {
    const st = current();
    if (!st) return;
    const ref = { type: 'analysis', card: cardId, section: sectionId };
    st.refs = addRefUnique(st.refs, ref);
    st.avoidId = cardId;
    const rect = boardApi()?.getCardWorldRect?.(cardId);
    if (rect) st.anchor = { x: rect.x + rect.w + 14, y: rect.y };
    const mode = boardApi()?.getMode?.() || 'board';
    if (st.place === 'closed') st.place = mode === 'board' ? 'float' : 'dock';
    mountWidget();
    dom.input.focus();
  }

  function openForDocument() {
    const st = current();
    if (!st) return;
    st.refs = addRefUnique(st.refs, { type: 'document' });
    st.avoidId = null;
    st.place = 'dock';
    mountWidget();
    dom.input.focus();
  }

  function openForExcerpt(ref) {
    const st = current();
    if (!st || !ref?.id || !ref?.text) return;
    st.refs = addRefUnique(st.refs, {
      type: 'excerpt',
      id: ref.id,
      text: ref.text,
      start: Number(ref.start) || 0,
      end: Number(ref.end) || 0,
    });
    st.place = 'dock';
    mountWidget();
    dom.input.focus();
  }

  function addContextRef(ref) {
    const st = current();
    if (!st || !ref) return false;
    const before = st.refs.length;
    st.refs = addRefUnique(st.refs, ref);
    renderRefs();
    renderLog();
    syncRefHighlights();
    return st.refs.length > before;
  }

  function isPointOverChat(clientX, clientY) {
    const st = current();
    if (!st || st.place === 'closed' || dom.widget.hidden) return false;
    const r = dom.widget.getBoundingClientRect();
    return clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom;
  }

  function setDragOver(on) {
    dom.widget.classList.toggle('drag-over', !!on);
  }

  function handleCardDrop(cardId) {
    setDragOver(false);
    const added = addContextRef({ type: 'card', id: cardId });
    toast(added ? `Добавлено в контекст: ${titleOf(cardId)}` : 'Карточка уже в контексте');
  }

  function isOpen() {
    const st = current();
    return !!st && st.place !== 'closed';
  }

  function getPlace() {
    return current()?.place || 'closed';
  }

  return {
    setActiveBoard,
    detachBoard,
    onBoardModeChange,
    onBoardTransform,
    openForCard,
    openAtPoint,
    openForAnalysis,
    openForDocument,
    openForExcerpt,
    addContextRef,
    closeToBubble,
    isPointOverChat,
    setDragOver,
    handleCardDrop,
    isOpen,
    getPlace,
    refreshUI: renderAll,
  };
}
