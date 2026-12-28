// Pure board helpers (no DOM): variable-height geometry, viewport fitting,
// edge routing, immutable board.json transforms preserving unknown fields,
// UTF-16 assembled text slicing, and serialized revision-checked saves.

export const SECTION_WIDTH = 310;
export const CARD_WIDTH = 268;
export const DEFAULT_SECTION_HEIGHT = 186;
export const DEFAULT_CARD_HEIGHT = 132;
export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 1.8;

export const CARD_KINDS = ['section', 'note', 'source', 'cut'];

export function defaultSize(kind) {
  return kind === 'section'
    ? { w: SECTION_WIDTH, h: DEFAULT_SECTION_HEIGHT }
    : { w: CARD_WIDTH, h: DEFAULT_CARD_HEIGHT };
}

export function cardRect(id, card, sizes = null) {
  const fallback = defaultSize(card.kind);
  const measured = sizes && (sizes instanceof Map ? sizes.get(id) : sizes[id]);
  const w = measured && measured.w > 0 ? measured.w : fallback.w;
  const h = measured && measured.h > 0 ? measured.h : fallback.h;
  const l = Number.isFinite(card.x) ? card.x : 0;
  const t = Number.isFinite(card.y) ? card.y : 0;
  return { id, l, t, r: l + w, b: t + h, w, h, x: l + w / 2, y: t + h / 2 };
}

export function allCardRects(board, sizes = null) {
  const out = [];
  for (const [id, card] of Object.entries(board?.cards || {})) {
    out.push(cardRect(id, card, sizes));
  }
  return out;
}

export function clampZoom(z) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
}

export function zoomAround(view, nextZoom, cx, cy) {
  const zoom = clampZoom(nextZoom);
  const ratio = zoom / view.zoom;
  return {
    zoom,
    dx: cx - (cx - view.dx) * ratio,
    dy: cy - (cy - view.dy) * ratio,
  };
}

export function applyWheel(view, { deltaX = 0, deltaY = 0, ctrlKey = false, metaKey = false, cx = 0, cy = 0 }) {
  if (ctrlKey || metaKey) {
    return zoomAround(view, view.zoom * Math.exp(-deltaY * 0.01), cx, cy);
  }
  return {
    zoom: view.zoom,
    dx: view.dx - deltaX,
    dy: view.dy - deltaY,
  };
}

export function screenToWorld(view, cx, cy, containerRect) {
  const left = containerRect?.left || 0;
  const top = containerRect?.top || 0;
  return {
    x: (cx - left - view.dx) / view.zoom,
    y: (cy - top - view.dy) / view.zoom,
  };
}

export function hitCard(rects, wx, wy, excludeId = null, pad = 16) {
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i];
    if (r.id === excludeId) continue;
    if (wx >= r.l - pad && wx <= r.r + pad && wy >= r.t - pad && wy <= r.b + pad) {
      return r;
    }
  }
  return null;
}

export function computeFitView(rects, viewport, opts = {}) {
  const width = viewport?.width || 0;
  const height = viewport?.height || 0;
  if (!rects || !rects.length || width <= 0 || height <= 0) {
    return { dx: 0, dy: 0, zoom: 1, collapseOrder: false };
  }
  const padX = opts.padX ?? 36;
  const padTop = opts.padTop ?? 28;
  const padBottom = opts.padBottom ?? 78;
  const minL = Math.min(...rects.map((r) => r.l)) - padX;
  const maxR = Math.max(...rects.map((r) => r.r)) + padX;
  const minT = Math.min(...rects.map((r) => r.t)) - padTop;
  const maxB = Math.max(...rects.map((r) => r.b)) + padBottom;
  const spanW = Math.max(SECTION_WIDTH, maxR - minL);
  const spanH = Math.max(DEFAULT_SECTION_HEIGHT, maxB - minT);

  let zoom = clampZoom(Math.min(1.12, width / spanW, height / spanH));
  if (zoom >= 0.994 && zoom < 1.04) zoom = 1;
  let dx = (width - spanW * zoom) / 2 - minL * zoom;
  let dy = (height - spanH * zoom) / 2 - minT * zoom;

  if (opts.initial && zoom < 0.76) {
    zoom = clampZoom(Math.min(1, (width - 28) / SECTION_WIDTH));
    const focus = (opts.firstId && rects.find((r) => r.id === opts.firstId)) || rects[0];
    dx = width / 2 - focus.x * zoom;
    dy = height / 2 - focus.y * zoom;
  }

  const orderWidth = opts.orderWidth ?? 268;
  const collapseOrder = width < 960 || zoom < 0.85 || (minL + padX) * zoom + dx < orderWidth;
  return { dx, dy, zoom, collapseOrder };
}

export function revealRect(view, rect, viewport, opts = {}) {
  const width = viewport?.width || 0;
  const height = viewport?.height || 0;
  if (!rect || width <= 0 || height <= 0) return { ...view, moved: false };
  let { dx, dy, zoom } = view;
  if (opts.ensureReadable && zoom < 0.68) {
    zoom = clampZoom(Math.min(1, (width - 28) / SECTION_WIDTH));
  }
  const left = rect.l * zoom + dx;
  const right = rect.r * zoom + dx;
  const top = rect.t * zoom + dy;
  const bottom = rect.b * zoom + dy;
  const orderW = opts.orderOpen ? (opts.orderWidth || 264) : 0;
  const orderH = opts.orderOpen ? (opts.orderHeight || 200) : 0;
  const underOrder = orderW > 0 && left < orderW + 24 && top < orderH + 24;
  const outOfView = left < 16 || right > width - 16 || top < 12 || bottom > height - 60 || underOrder;
  if (!outOfView && zoom === view.zoom) return { dx, dy, zoom, moved: false, collapseOrder: false };
  dx = width / 2 - rect.x * zoom;
  dy = (height - 24) / 2 - rect.y * zoom;
  const collapseOrder = width < 700 || (rect.l * zoom + dx < 270 && rect.t * zoom + dy < 210);
  return { dx, dy, zoom, moved: true, collapseOrder };
}

const fmt = (n) => Math.round(n * 10) / 10;

// Spine arrow from section A to section B, accounting for variable card heights.
export function spineEdgePath(a, b) {
  if (!a || !b) return null;
  const dir = a.x <= b.x ? 1 : -1;
  let x1 = dir === 1 ? a.r : a.l;
  let x2 = (dir === 1 ? b.l : b.r) - dir * 6;
  let y1 = a.y;
  let y2 = b.y;
  const vertGap = Math.max(a.h, b.h) * 0.72;
  let d;
  if (b.t > a.b + 20 && b.x < a.x - Math.max(a.w, b.w) * 0.6) {
    // Row wrap: route cleanly from the right of row N's last section through
    // the horizontal gutter above row N+1's first section.
    x1 = a.r;
    y1 = a.y;
    x2 = b.x;
    y2 = b.t - 6;
    const outX = a.r + 28;
    const gutterY = b.t - 32;
    d = `M${fmt(x1)} ${fmt(y1)} H${fmt(outX)} V${fmt(gutterY)} H${fmt(x2)} V${fmt(y2)}`;
  } else if (Math.abs(x1 - x2) > 260 && Math.abs(y1 - y2) < Math.max(a.h, b.h) + 20) {
    const above = dir > 0;
    const route = above ? Math.min(a.t, b.t) - 32 : Math.max(a.b, b.b) + 32;
    x1 = a.x + dir * Math.min(74, a.w * 0.25);
    x2 = b.x - dir * Math.min(74, b.w * 0.25);
    y1 = above ? a.t : a.b;
    y2 = above ? b.t - 6 : b.b + 6;
    d = `M${fmt(x1)} ${fmt(y1)} V${fmt(route)} H${fmt(x2)} V${fmt(y2)}`;
  } else if (Math.abs(a.x - b.x) < Math.max(a.w, b.w) + 20 && Math.abs(y1 - y2) > vertGap) {
    x1 = a.x;
    x2 = b.x;
    y1 = a.y < b.y ? a.b : a.t;
    y2 = a.y < b.y ? b.t - 6 : b.b + 6;
    const mid = (y1 + y2) / 2;
    d = `M${fmt(x1)} ${fmt(y1)} C${fmt(x1)} ${fmt(mid)} ${fmt(x2)} ${fmt(mid)} ${fmt(x2)} ${fmt(y2)}`;
  } else {
    const mid = (x1 + x2) / 2;
    d = `M${fmt(x1)} ${fmt(y1)} C${fmt(mid)} ${fmt(y1)} ${fmt(mid)} ${fmt(y2)} ${fmt(x2)} ${fmt(y2)}`;
  }
  return { d, startX: fmt(x1), startY: fmt(y1) };
}

// Dashed relation link between two cards with variable heights.
export function linkEdgePath(a, b) {
  if (!a || !b) return null;
  const verticalThreshold = (a.h + b.h) * 0.42;
  if (Math.abs(a.y - b.y) > verticalThreshold) {
    const down = a.y < b.y;
    const y1 = down ? a.b : a.t;
    const y2 = down ? b.t : b.b;
    const mid = (y1 + y2) / 2;
    return `M${fmt(a.x)} ${fmt(y1)} C${fmt(a.x)} ${fmt(mid)} ${fmt(b.x)} ${fmt(mid)} ${fmt(b.x)} ${fmt(y2)}`;
  }
  const right = a.x <= b.x;
  const x1 = right ? a.r : a.l;
  const x2 = right ? b.l : b.r;
  const mid = (x1 + x2) / 2;
  return `M${fmt(x1)} ${fmt(a.y)} C${fmt(mid)} ${fmt(a.y)} ${fmt(mid)} ${fmt(b.y)} ${fmt(x2)} ${fmt(b.y)}`;
}

// Live preview path while dragging a link from a card's port to either a
// hovered target card rect or a raw world point { x, y }.
export function liveLinkPath(sourceRect, target) {
  if (!sourceRect || !target) return null;
  if (Number.isFinite(target.l) && Number.isFinite(target.r)) {
    return linkEdgePath(sourceRect, target);
  }
  const x1 = sourceRect.x;
  const y1 = sourceRect.b;
  const x2 = target.x;
  const y2 = target.y;
  const dy = y2 - y1;
  const len = dy >= 0 ? Math.max(24, dy * 0.5) : Math.max(48, Math.abs(dy) * 0.45);
  return `M${fmt(x1)} ${fmt(y1)} C${fmt(x1)} ${fmt(y1 + len)} ${fmt(x2)} ${fmt(y2 - len)} ${fmt(x2)} ${fmt(y2)}`;
}

// Find a non-overlapping spot for a newly created or placed card.
export function findFreePosition(rects, kind = 'note', anchor = null) {
  const { w, h } = defaultSize(kind);
  const padX = 28;
  const padY = 24;
  if (!rects || !rects.length) {
    return { x: 80, y: 120 };
  }
  const overlaps = (x, y) => rects.some(
    (r) => x < r.r + padX && x + w + padX > r.l && y < r.b + padY && y + h + padY > r.t,
  );

  if (anchor) {
    const vGap = 64;
    const candidates = [
      { x: Math.round(anchor.l), y: Math.round(anchor.t - h - vGap) },
      { x: Math.round(anchor.l), y: Math.round(anchor.b + vGap) },
      { x: Math.round(anchor.r + 54), y: Math.round(anchor.t) },
      { x: Math.round(anchor.l - w - 54), y: Math.round(anchor.t) },
    ];
    for (const c of candidates) {
      if (!overlaps(c.x, c.y)) return c;
    }
  }

  if (kind === 'section') {
    const maxR = Math.max(...rects.map((r) => r.r));
    const baseY = Math.round(anchor ? anchor.t : Math.min(...rects.map((r) => r.t)));
    let x = Math.round(maxR + 72);
    for (let i = 0; i < 12; i++) {
      if (!overlaps(x, baseY)) return { x, y: baseY };
      x += w + 48;
    }
    return { x, y: baseY };
  }

  const minL = Math.min(...rects.map((r) => r.l));
  const maxB = Math.max(...rects.map((r) => r.b));
  const baseY = Math.round(maxB + 48);
  for (let row = 0; row < 8; row++) {
    const y = baseY + row * (h + 40);
    for (let col = 0; col < 6; col++) {
      const x = Math.round(minL + col * (w + 40));
      if (!overlaps(x, y)) return { x, y };
    }
  }
  return { x: Math.round(minL), y: baseY };
}

// ---------------------------------------------------------------------------
// Immutable board.json transformations (preserving all unknown fields)
// ---------------------------------------------------------------------------

export function cloneBoard(board) {
  const cards = {};
  for (const [id, meta] of Object.entries(board.cards || {})) {
    cards[id] = { ...meta };
  }
  return {
    ...board,
    spine: [...(board.spine || [])],
    cards,
    links: (board.links || []).map((l) => ({ ...l })),
  };
}

export function moveCard(board, id, x, y) {
  if (!board.cards || !Object.hasOwn(board.cards, id)) return board;
  const next = cloneBoard(board);
  next.cards[id] = { ...next.cards[id], x: Math.round(x), y: Math.round(y) };
  return next;
}

export function reorderSpine(board, id, toIndex) {
  const fromIndex = (board.spine || []).indexOf(id);
  if (fromIndex < 0) return board;
  const clamped = Math.max(0, Math.min(board.spine.length - 1, toIndex));
  if (clamped === fromIndex) return board;
  const next = cloneBoard(board);
  next.spine.splice(fromIndex, 1);
  next.spine.splice(clamped, 0, id);
  return next;
}

export function includeInSpine(board, id) {
  if (!board.cards || board.cards[id]?.kind !== 'section') return board;
  if (board.spine.includes(id)) return board;
  const next = cloneBoard(board);
  next.spine.push(id);
  return next;
}

export function excludeFromSpine(board, id) {
  if (!board.spine.includes(id)) return board;
  const next = cloneBoard(board);
  next.spine = next.spine.filter((sid) => sid !== id);
  return next;
}

export function setCardLinks(board, fromId, targetIds) {
  if (!board.cards || !Object.hasOwn(board.cards, fromId)) return board;
  const validTargets = [];
  const seen = new Set();
  for (const to of targetIds || []) {
    if (to === fromId || seen.has(to) || !Object.hasOwn(board.cards, to)) continue;
    seen.add(to);
    validTargets.push(to);
  }
  const existingByTo = new Map();
  const kept = [];
  for (const link of board.links || []) {
    if (link.from === fromId) {
      if (!existingByTo.has(link.to)) existingByTo.set(link.to, link);
    } else {
      kept.push({ ...link });
    }
  }
  for (const to of validTargets) {
    const prev = existingByTo.get(to);
    kept.push(prev ? { ...prev } : { from: fromId, to });
  }
  const next = cloneBoard(board);
  next.links = kept;
  return next;
}

// Add a single relation link without duplicating an existing (from -> to) link.
export function addLink(board, fromId, toId) {
  if (!fromId || !toId || fromId === toId) return board;
  if (!board.cards || !Object.hasOwn(board.cards, fromId) || !Object.hasOwn(board.cards, toId)) return board;
  if ((board.links || []).some((l) => l.from === fromId && l.to === toId)) return board;
  const next = cloneBoard(board);
  next.links.push({ from: fromId, to: toId });
  return next;
}

// Apply post-creation spine inclusion and/or relation link to an already-created card id.
export function attachNewCard(board, id, { include = false, linkTo = '' } = {}) {
  if (!board.cards || !Object.hasOwn(board.cards, id)) return board;
  let next = board;
  if (include && next.cards[id].kind === 'section') {
    next = includeInSpine(next, id);
  }
  if (linkTo && Object.hasOwn(next.cards, linkTo)) {
    next = addLink(next, id, linkTo);
  }
  return next;
}

export function changeCardKind(board, id, kind) {
  if (!CARD_KINDS.includes(kind)) return board;
  if (!board.cards || !Object.hasOwn(board.cards, id)) return board;
  const next = cloneBoard(board);
  next.cards[id] = { ...next.cards[id], kind };
  if (kind !== 'section') {
    next.spine = next.spine.filter((sid) => sid !== id);
  }
  return next;
}

export function placeUnplacedCard(board, id, { kind = 'note', x = 80, y = 120, include = false } = {}) {
  if (!id || (board.cards && Object.hasOwn(board.cards, id))) return board;
  const safeKind = CARD_KINDS.includes(kind) ? kind : 'note';
  const next = cloneBoard(board);
  next.cards[id] = { kind: safeKind, x: Math.round(x), y: Math.round(y) };
  if (safeKind === 'section' && include && !next.spine.includes(id)) {
    next.spine.push(id);
  }
  return next;
}

export function setCardUrl(board, id, url) {
  if (!board.cards || !Object.hasOwn(board.cards, id)) return board;
  const next = cloneBoard(board);
  const card = { ...next.cards[id] };
  if (url) card.url = url;
  else delete card.url;
  next.cards[id] = card;
  return next;
}

// ---------------------------------------------------------------------------
// Tidy layout by spine order (pure, variable-height, overlap-free)
// ---------------------------------------------------------------------------

function measuredSize(id, card, sizes) {
  const fallback = defaultSize(card.kind);
  const m = sizes && (sizes instanceof Map ? sizes.get(id) : sizes[id]);
  return {
    w: m && m.w > 0 ? m.w : fallback.w,
    h: m && m.h > 0 ? m.h : fallback.h,
  };
}

// Arrange spine sections in ordered rows, place linked materials right beneath
// their primary spine section (earliest in spine order if linked to several),
// and group outside-spine sections and unlinked cards in separate rows below.
// Never mutates `spine`, `links`, or unknown fields.
export function tidyBoardLayout(board, sizes = null, opts = {}) {
  const allIds = Object.keys(board?.cards || {});
  if (!allIds.length) return board;

  const colGap = opts.colGap ?? 72;
  const rowGap = opts.rowGap ?? 76;
  const matLeadGap = opts.matLeadGap ?? 36;
  const matStackGap = opts.matStackGap ?? 24;
  const groupGap = opts.groupGap ?? 92;
  const bottomGapX = opts.bottomGapX ?? 48;
  const bottomGapY = opts.bottomGapY ?? 36;
  const startX = opts.startX ?? 60;
  const startY = opts.startY ?? 80;

  const spineIds = (board.spine || []).filter((id) => Object.hasOwn(board.cards, id));
  const spineIndex = new Map(spineIds.map((id, idx) => [id, idx]));

  // Map each non-section card to its primary linked spine section (if any).
  // When a material links to multiple spine sections, attach it to the earliest
  // one in spine order so placement is deterministic and overlap-free.
  const attached = new Map(spineIds.map((id) => [id, []]));
  const placed = new Set(spineIds);
  const links = board.links || [];

  for (const id of allIds) {
    if (placed.has(id)) continue;
    const meta = board.cards[id];
    if (meta.kind === 'section') continue;
    let bestSec = null;
    let bestIdx = Infinity;
    for (const l of links) {
      let candidate = null;
      if (l.from === id && spineIndex.has(l.to)) candidate = l.to;
      else if (l.to === id && spineIndex.has(l.from)) candidate = l.from;
      if (candidate != null) {
        const idx = spineIndex.get(candidate);
        if (idx < bestIdx) {
          bestIdx = idx;
          bestSec = candidate;
        }
      }
    }
    if (bestSec != null) {
      attached.get(bestSec).push(id);
      placed.add(id);
    }
  }

  // Remaining cards: outside-spine sections first, then unlinked materials.
  const outsideSections = [];
  const unlinkedMaterials = [];
  for (const id of allIds) {
    if (placed.has(id)) continue;
    if (board.cards[id].kind === 'section') outsideSections.push(id);
    else unlinkedMaterials.push(id);
  }
  const bottomIds = [...outsideSections, ...unlinkedMaterials];

  const next = cloneBoard(board);
  let cursorY = startY;

  if (spineIds.length > 0) {
    const cols = opts.cols ?? (spineIds.length <= 4 ? spineIds.length : spineIds.length <= 6 ? 3 : 4);
    for (let rowStart = 0; rowStart < spineIds.length; rowStart += cols) {
      const rowSlice = spineIds.slice(rowStart, rowStart + cols);
      let cursorX = startX;
      let rowMaxBottom = cursorY;

      for (const secId of rowSlice) {
        const secSize = measuredSize(secId, board.cards[secId], sizes);
        const mats = attached.get(secId) || [];
        let colW = secSize.w;
        for (const mId of mats) {
          colW = Math.max(colW, measuredSize(mId, board.cards[mId], sizes).w);
        }

        next.cards[secId] = { ...next.cards[secId], x: Math.round(cursorX), y: Math.round(cursorY) };
        let colBottom = cursorY + secSize.h;

        if (mats.length > 0) {
          let matY = colBottom + matLeadGap;
          for (const mId of mats) {
            const mSize = measuredSize(mId, board.cards[mId], sizes);
            next.cards[mId] = { ...next.cards[mId], x: Math.round(cursorX), y: Math.round(matY) };
            matY += mSize.h + matStackGap;
          }
          colBottom = matY - matStackGap;
        }

        if (colBottom > rowMaxBottom) rowMaxBottom = colBottom;
        cursorX += colW + colGap;
      }

      cursorY = rowMaxBottom + rowGap;
    }
  }

  if (bottomIds.length > 0) {
    let rowY = spineIds.length > 0 ? cursorY - rowGap + groupGap : startY;
    const bottomCols = opts.bottomCols ?? 4;
    for (let i = 0; i < bottomIds.length; i += bottomCols) {
      const slice = bottomIds.slice(i, i + bottomCols);
      let rowX = startX;
      let rowMaxH = 0;
      for (const id of slice) {
        const sz = measuredSize(id, board.cards[id], sizes);
        next.cards[id] = { ...next.cards[id], x: Math.round(rowX), y: Math.round(rowY) };
        rowX += sz.w + bottomGapX;
        if (sz.h > rowMaxH) rowMaxH = sz.h;
      }
      rowY += rowMaxH + bottomGapY;
    }
  }

  return next;
}

export function cardPositionsSnapshot(board) {
  const out = {};
  for (const [id, meta] of Object.entries(board?.cards || {})) {
    out[id] = { x: meta.x, y: meta.y };
  }
  return out;
}

export function positionsChanged(a, b) {
  const keys = Object.keys(a || {});
  if (keys.length !== Object.keys(b || {}).length) return true;
  for (const id of keys) {
    if (!b?.[id] || a[id].x !== b[id].x || a[id].y !== b[id].y) return true;
  }
  return false;
}

export function canRestorePositions(board, expectedAfter) {
  if (!board?.cards || !expectedAfter) return false;
  for (const [id, pos] of Object.entries(expectedAfter)) {
    const cur = board.cards[id];
    if (!cur) continue;
    if (cur.x !== pos.x || cur.y !== pos.y) return false;
  }
  return true;
}

export function restoreCardPositions(board, beforePositions) {
  if (!board?.cards || !beforePositions) return board;
  const next = cloneBoard(board);
  for (const [id, pos] of Object.entries(beforePositions)) {
    if (!Object.hasOwn(next.cards, id)) continue;
    next.cards[id] = { ...next.cards[id], x: pos.x, y: pos.y };
  }
  return next;
}

// ---------------------------------------------------------------------------
// Paths, URLs, markdown, UTF-16 ranges, and hash helpers
// ---------------------------------------------------------------------------

export function cardDocPath(boardPath, cardId) {
  const base = String(boardPath || '').replace(/\/+$/, '');
  if (!base || base === '.') return `cards/${cardId}.md`;
  return `${base}/cards/${cardId}.md`;
}

export function boardDisplayName(boardPath) {
  const base = String(boardPath || '').replace(/\/+$/, '');
  if (!base || base === '.') return 'Доска';
  return base.split('/').pop() || base;
}

export function defaultBoardPathFromDoc(docPath) {
  return String(docPath || '').replace(/\.mdx?$/i, '').replace(/\/+$/, '') || 'board';
}

export function validateHttpUrl(url) {
  const raw = String(url ?? '');
  if (!raw) return null;
  if (raw.length > 2048) return 'Ссылка слишком длинная';
  if (/[\s\x00-\x1f\x7f]/.test(raw)) return 'Ссылка не должна содержать пробелов';
  const lower = raw.toLowerCase();
  let rest = null;
  if (lower.startsWith('http://')) rest = lower.slice(7);
  else if (lower.startsWith('https://')) rest = lower.slice(8);
  else return 'Ссылка должна начинаться с http:// или https://';
  if (!rest || /^[/?#]/.test(rest)) return 'В ссылке должен быть указан адрес сайта';
  return null;
}

export function formatCardMarkdown(title, body = '') {
  const cleanTitle = String(title || '').trim();
  const cleanBody = String(body || '').trim();
  if (!cleanTitle && !cleanBody) return '';
  if (!cleanTitle) return cleanBody + '\n';
  if (!cleanBody) return `## ${cleanTitle}\n`;
  return `## ${cleanTitle}\n\n${cleanBody}\n`;
}

// Slice assembled text by UTF-16 ranges returned by GET /api/board/text.
// JavaScript String.prototype.slice uses UTF-16 code units directly.
export function sliceAssembledText(text, ranges) {
  const str = String(text || '');
  return (ranges || []).map((r) => ({
    id: r.id,
    start: r.start,
    end: r.end,
    text: str.slice(r.start, r.end),
  }));
}

export function assembledTextFingerprint(payload) {
  return JSON.stringify([payload?.text || '', payload?.ranges || []]);
}

export function docHash(docPath) {
  return '#' + encodeURIComponent(docPath);
}

export function boardHash(boardPath) {
  return '#board:' + encodeURIComponent(boardPath);
}

export function boardCardHash(boardPath, cardId) {
  return '#board:' + encodeURIComponent(boardPath) + '/card:' + encodeURIComponent(cardId);
}

export function parseLocationHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  if (!raw) return null;
  if (raw.startsWith('board:')) {
    const rest = raw.slice(6);
    const sep = rest.indexOf('/card:');
    if (sep >= 0) {
      try {
        const boardPath = decodeURIComponent(rest.slice(0, sep));
        const cardId = decodeURIComponent(rest.slice(sep + 6));
        if (boardPath && cardId) return { type: 'card', boardPath, cardId };
      } catch {
        return null;
      }
      return null;
    }
    try {
      return { type: 'board', path: decodeURIComponent(rest) };
    } catch {
      return null;
    }
  }
  try {
    return { type: 'doc', path: decodeURIComponent(raw) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Source analysis helpers (pure: triggers, priority, tooltip placement, errors)
// ---------------------------------------------------------------------------

export const ANALYSIS_HARNESSES = ['codex', 'coddy'];

// All sections linked (in either direction) to a given source card, ordered by
// spine position first and then remaining sections.
export function linkedSectionsForSource(board, sourceId) {
  if (!board?.cards || board.cards[sourceId]?.kind !== 'section' && board.cards[sourceId]?.kind !== 'source') {
    return [];
  }
  if (board.cards[sourceId]?.kind !== 'source') return [];
  const found = new Set();
  for (const link of board.links || []) {
    if (link.from === sourceId && board.cards[link.to]?.kind === 'section') {
      found.add(link.to);
    } else if (link.to === sourceId && board.cards[link.from]?.kind === 'section') {
      found.add(link.from);
    }
  }
  const spineIdx = new Map((board.spine || []).map((id, idx) => [id, idx]));
  return [...found].sort((a, b) => {
    const ia = spineIdx.has(a) ? spineIdx.get(a) : Infinity;
    const ib = spineIdx.has(b) ? spineIdx.get(b) : Infinity;
    if (ia !== ib) return ia - ib;
    return a.localeCompare(b);
  });
}

function sourceSectionPairSet(board) {
  const pairs = new Map();
  if (!board?.cards) return pairs;
  for (const link of board.links || []) {
    const a = board.cards[link.from];
    const b = board.cards[link.to];
    if (!a || !b) continue;
    if (a.kind === 'source' && b.kind === 'section') {
      pairs.set(`${link.from}\0${link.to}`, { card: link.from, section: link.to });
    } else if (b.kind === 'source' && a.kind === 'section') {
      pairs.set(`${link.to}\0${link.from}`, { card: link.to, section: link.from });
    }
  }
  return pairs;
}

// Decide which (card, section) pairs should trigger POST /api/board/analyze.
// Only runs on explicit user link creation or source URL edits; never on board
// open, polling, or 409 retries.
export function analysisPairsToTrigger(prevBoard, nextBoard, trigger, opts = {}) {
  if (!nextBoard?.cards || opts.isRetry) return [];
  if (trigger === 'link' || trigger === 'create') {
    const before = sourceSectionPairSet(prevBoard);
    const after = sourceSectionPairSet(nextBoard);
    const out = [];
    for (const [key, pair] of after.entries()) {
      if (!before.has(key)) out.push(pair);
    }
    return out;
  }
  if (trigger === 'url' && opts.cardId) {
    const cardId = opts.cardId;
    if (nextBoard.cards[cardId]?.kind !== 'source') return [];
    const prevUrl = prevBoard?.cards?.[cardId]?.url || '';
    const nextUrl = nextBoard.cards[cardId]?.url || '';
    if (prevUrl === nextUrl) return [];
    return linkedSectionsForSource(nextBoard, cardId).map((section) => ({ card: cardId, section }));
  }
  return [];
}

export function buildAnalyzeRequest({ path, card, section, harness, model, force = false }) {
  const safeHarness = ANALYSIS_HARNESSES.includes(harness) ? harness : 'codex';
  const body = { path, card, section, harness: safeHarness, force: !!force };
  const cleanModel = typeof model === 'string' ? model.trim() : '';
  if (cleanModel) body.model = cleanModel;
  return body;
}

const ANALYSIS_BADGE_MAP = {
  running: { key: 'running', icon: 'busy', label: 'Агент читает', tone: 'reading', rank: 0 },
  queued: { key: 'queued', icon: 'time', label: 'В очереди', tone: 'reading', rank: 1 },
  disputes: { key: 'disputes', icon: 'oppose', label: 'Спорит', tone: 'oppose', rank: 2 },
  adds: { key: 'adds', icon: 'plus', label: 'Дополняет', tone: 'plus', rank: 3 },
  supports: { key: 'supports', icon: 'check', label: 'Подтверждает', tone: 'agree', rank: 4 },
  none: { key: 'none', icon: 'minus', label: 'Не относится', tone: 'none', rank: 5 },
  failed: { key: 'failed', icon: 'error', label: 'Не удалось', tone: 'failed', rank: 6 },
};

export function analysisBadge(a) {
  if (!a) return null;
  if (a.state === 'running') return ANALYSIS_BADGE_MAP.running;
  if (a.state === 'queued') return ANALYSIS_BADGE_MAP.queued;
  if (a.state === 'failed') return ANALYSIS_BADGE_MAP.failed;
  if (a.state === 'done') {
    if (a.relation && ANALYSIS_BADGE_MAP[a.relation]) return ANALYSIS_BADGE_MAP[a.relation];
    if (a.read === 'failed') return ANALYSIS_BADGE_MAP.failed;
    return ANALYSIS_BADGE_MAP.none;
  }
  return ANALYSIS_BADGE_MAP.failed;
}

export function analysisPriority(a) {
  const badge = analysisBadge(a);
  return badge ? badge.rank : 99;
}

// Sort analyses for one source card by priority (work in progress, then
// disputes, adds, supports, none, failed) and return primary badge + count +
// companion modifiers (partial, stale) shown alongside the relation badge.
export function summarizeCardAnalyses(analyses, spine = []) {
  if (!Array.isArray(analyses) || !analyses.length) return null;
  const spineIdx = new Map((spine || []).map((id, idx) => [id, idx]));
  const sorted = [...analyses].sort((a, b) => {
    const diff = analysisPriority(a) - analysisPriority(b);
    if (diff !== 0) return diff;
    const ia = spineIdx.has(a.section) ? spineIdx.get(a.section) : Infinity;
    const ib = spineIdx.has(b.section) ? spineIdx.get(b.section) : Infinity;
    if (ia !== ib) return ia - ib;
    return String(a.section || '').localeCompare(String(b.section || ''));
  });
  const primary = sorted[0];
  const badge = analysisBadge(primary);
  const modifiers = [];
  if (primary.state === 'done' && primary.read === 'partial') {
    modifiers.push({ key: 'partial', icon: 'partial', label: 'Прочитано не полностью', tone: 'partial' });
  }
  if (primary.stale && primary.state !== 'running' && primary.state !== 'queued') {
    modifiers.push({ key: 'stale', icon: 'time', label: 'Устарело', tone: 'stale' });
  }
  return {
    primary,
    badge,
    count: sorted.length,
    modifiers,
    items: sorted,
  };
}

function rectOverlapArea(a, b, pad = 0) {
  const x1 = Math.max(a.left, b.left - pad);
  const y1 = Math.max(a.top, b.top - pad);
  const x2 = Math.min(a.right, b.right + pad);
  const y2 = Math.min(a.bottom, b.bottom + pad);
  return x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0;
}

// Place the analysis tooltip inside the viewport without covering any linked
// section card (or the source card itself whenever space permits).
export function placeAnalysisTooltip(cardRect, sectionRects, tipSize, viewport, margin = 10) {
  const vw = Math.max(1, viewport?.width || 1200);
  const vh = Math.max(1, viewport?.height || 800);
  const tw = Math.min(Math.max(1, tipSize?.width || 280), Math.max(1, vw - margin * 2));
  const th = Math.min(Math.max(1, tipSize?.height || 120), Math.max(1, vh - margin * 2));
  const sections = (sectionRects || []).filter((r) => r && Number.isFinite(r.left) && Number.isFinite(r.top));

  const clampX = (x) => Math.max(margin, Math.min(vw - tw - margin, x));
  const clampY = (y) => Math.max(margin, Math.min(vh - th - margin, y));

  const cx = cardRect.left + (cardRect.right - cardRect.left) / 2;
  const cy = cardRect.top + (cardRect.bottom - cardRect.top) / 2;

  const rawCandidates = [
    // Centered above, below, right, left of card.
    { x: cx - tw / 2, y: cardRect.top - th - margin },
    { x: cx - tw / 2, y: cardRect.bottom + margin },
    { x: cardRect.right + margin, y: cy - th / 2 },
    { x: cardRect.left - tw - margin, y: cy - th / 2 },
    // Edge-aligned above/below/sides.
    { x: cardRect.left, y: cardRect.top - th - margin },
    { x: cardRect.right - tw, y: cardRect.top - th - margin },
    { x: cardRect.left, y: cardRect.bottom + margin },
    { x: cardRect.right - tw, y: cardRect.bottom + margin },
    { x: cardRect.right + margin, y: cardRect.top },
    { x: cardRect.right + margin, y: cardRect.bottom - th },
    { x: cardRect.left - tw - margin, y: cardRect.top },
    { x: cardRect.left - tw - margin, y: cardRect.bottom - th },
  ];

  // Escape candidates positioned just outside each linked section.
  for (const s of sections) {
    rawCandidates.push(
      { x: cx - tw / 2, y: s.top - th - margin },
      { x: cx - tw / 2, y: s.bottom + margin },
      { x: s.right + margin, y: cy - th / 2 },
      { x: s.left - tw - margin, y: cy - th / 2 },
      { x: s.right + margin, y: s.top },
      { x: s.left - tw - margin, y: s.top },
    );
  }

  function isBetter(cand, cur) {
    if (!cur) return true;
    if ((cand.secOverlap === 0) !== (cur.secOverlap === 0)) return cand.secOverlap === 0;
    if (cand.secOverlap !== cur.secOverlap) return cand.secOverlap < cur.secOverlap;
    if ((cand.cardOverlap === 0) !== (cur.cardOverlap === 0)) return cand.cardOverlap === 0;
    if (cand.cardOverlap !== cur.cardOverlap) return cand.cardOverlap < cur.cardOverlap;
    if (cand.dist !== cur.dist) return cand.dist < cur.dist;
    return cand.i < cur.i;
  }

  let best = null;
  for (let i = 0; i < rawCandidates.length; i++) {
    const x = Math.round(clampX(rawCandidates[i].x));
    const y = Math.round(clampY(rawCandidates[i].y));
    const box = { left: x, top: y, right: x + tw, bottom: y + th };
    let secOverlap = 0;
    for (const s of sections) secOverlap += rectOverlapArea(box, s, 4);
    const cardOverlap = rectOverlapArea(box, cardRect, 2);
    const dist = Math.hypot(x + tw / 2 - cx, y + th / 2 - cy);

    const cand = { left: x, top: y, secOverlap, cardOverlap, dist, i };
    if (isBetter(cand, best)) best = cand;
  }

  return best ? { left: best.left, top: best.top } : { left: margin, top: margin };
}

export function humanizeAnalysisError(raw) {
  const technical = String(raw || '').trim();
  if (!technical) return { short: 'Не удалось выполнить разбор', technical: '' };
  const lower = technical.toLowerCase();
  if (lower.includes('local/private/special') || lower.includes('no usable address')) {
    return { short: 'Адрес ведёт в локальную или закрытую сеть', technical };
  }
  if (lower.includes('unsupported content-type') || lower.includes('missing content-type') || lower.includes('application/pdf') || lower.includes('unsupported source content')) {
    return { short: 'Неподдерживаемый формат страницы (например, PDF)', technical };
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return { short: 'Страница или агент не ответили вовремя', technical };
  }
  if (lower.includes('redirect')) {
    return { short: 'Слишком много перенаправлений по ссылке', technical };
  }
  if (lower.includes('403') || lower.includes('forbidden') || lower.includes('401') || lower.includes('unauthorized')) {
    return { short: 'Сайт закрыл доступ к странице', technical };
  }
  if (lower.includes('404') || lower.includes('not found')) {
    return { short: 'Страница по ссылке не найдена', technical };
  }
  if (lower.includes('only a heading') || lower.includes('no text') || lower.includes('empty source') || lower.includes('nothing to analyze')) {
    return { short: 'Страница не открылась, а в карточке нет текста для разбора', technical };
  }
  if (lower.includes('did not return one json') || lower.includes('invalid analysis json')) {
    return { short: 'Агент вернул ответ в неожиданном формате', technical };
  }
  if (lower.includes('unsupported harness')) {
    return { short: 'Выбранный агент не поддерживается для разбора', technical };
  }
  if (lower.includes('downloading ') || lower.includes('reading the body') || lower.includes('dns') || lower.includes('connection')) {
    return { short: 'Не удалось открыть страницу по ссылке', technical };
  }
  if (lower.includes('agent') || lower.includes('exit') || lower.includes('codex') || lower.includes('coddy')) {
    return { short: 'Агент завершился с ошибкой', technical };
  }
  return { short: 'Не удалось выполнить разбор', technical };
}

// ---------------------------------------------------------------------------
// Serialized mutation queue for board.json (one request in flight at a time)
// ---------------------------------------------------------------------------

export function createSaveQueue() {
  let tail = Promise.resolve();
  let inFlight = 0;

  return {
    get busy() {
      return inFlight > 0;
    },
    enqueue(fn) {
      inFlight += 1;
      const run = tail.then(fn, fn);
      tail = run.then(
        () => { inFlight -= 1; },
        () => { inFlight -= 1; },
      );
      return run;
    },
  };
}
