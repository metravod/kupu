// Pure helpers for Stage 3 board agent chat, context refs, floating window
// placement, server proposal dependencies/formatting, and post-apply analysis.

export function refKey(ref) {
  if (!ref || typeof ref !== 'object') return '';
  switch (ref.type) {
    case 'card':
      return `card|${ref.id || ''}`;
    case 'excerpt':
      return `excerpt|${ref.id || ''}|${ref.start ?? ''}|${ref.end ?? ''}`;
    case 'analysis':
      return `analysis|${ref.card || ''}|${ref.section || ''}`;
    case 'document':
      return 'document';
    default:
      return JSON.stringify(ref);
  }
}

export function toApiRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  switch (ref.type) {
    case 'card':
      return ref.id ? { type: 'card', id: String(ref.id) } : null;
    case 'excerpt':
      return ref.id && typeof ref.text === 'string'
        ? {
            type: 'excerpt',
            id: String(ref.id),
            text: ref.text,
            start: Number(ref.start) || 0,
            end: Number(ref.end) || 0,
          }
        : null;
    case 'analysis':
      return ref.card && ref.section
        ? { type: 'analysis', card: String(ref.card), section: String(ref.section) }
        : null;
    case 'document':
      return { type: 'document' };
    default:
      return null;
  }
}

export function addRefUnique(refs, ref) {
  const key = refKey(ref);
  if (!key) return refs || [];
  const list = Array.isArray(refs) ? refs : [];
  if (list.some((r) => refKey(r) === key)) return list;
  return [...list, ref];
}

export function removeRefAt(refs, index) {
  const list = Array.isArray(refs) ? refs : [];
  if (index < 0 || index >= list.length) return list;
  return [...list.slice(0, index), ...list.slice(index + 1)];
}

export function replaceEntryRef(refs, prevEntryKey, nextRef) {
  const list = Array.isArray(refs) ? refs : [];
  const nextKey = refKey(nextRef);
  if (!nextKey) return list;
  const filtered = prevEntryKey && prevEntryKey !== nextKey
    ? list.filter((r) => refKey(r) !== prevEntryKey)
    : list;
  return addRefUnique(filtered, nextRef);
}

export function refCardIds(refs) {
  const out = [];
  const seen = new Set();
  for (const r of refs || []) {
    const ids = r.type === 'analysis' ? [r.card, r.section] : r.id ? [r.id] : [];
    for (const id of ids) {
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export function refLabel(ref, titleOf) {
  const name = (id) => (typeof titleOf === 'function' ? titleOf(id) : id) || id;
  if (!ref) return '';
  if (ref.label) return ref.label;
  switch (ref.type) {
    case 'card':
      return name(ref.id);
    case 'excerpt':
      return `Цитата · ${name(ref.id)}`;
    case 'analysis':
      return `Разбор · ${name(ref.card)}`;
    case 'document':
      return 'Сплошной текст';
    default:
      return '';
  }
}

export function quickPromptsForContext(refs, board, analyses = []) {
  const list = Array.isArray(refs) ? refs : [];
  const primaryId = refCardIds(list)[0] || null;
  const primaryCard = primaryId ? board?.cards?.[primaryId] : null;
  const hasAnalysis =
    list.some((r) => r.type === 'analysis' || r.type === 'excerpt') ||
    (primaryId && (analyses || []).some((a) => a.card === primaryId));

  if (hasAnalysis) {
    return ['Что с этим спорит?', 'Поищи источники', 'Вытащи источники'];
  }
  if (!primaryCard || primaryCard.kind === 'section') {
    return ['Разложи на разделы', 'Вытащи источники', 'Поищи источники', 'Что с этим спорит?'];
  }
  return ['Поищи источники', 'Что с этим спорит?', 'Вытащи источники'];
}

// Strip fenced ```kupu-board ... ``` blocks from agent reply prose so the UI
// renders clean text alongside the structured proposal widget.
export function stripProposalBlock(text) {
  const str = String(text || '');
  return str.replace(/```kupu-board[^\n]*\n[\s\S]*?```/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------------------
// Proposal item dependencies, descriptions, skip calculation, and analysis pairs
// ---------------------------------------------------------------------------

export function proposalDefinedRefs(proposal) {
  // Maps each local ref defined by `split` or `add` -> { itemId, kind, title, url, in_text }
  const map = new Map();
  for (const item of proposal?.items || []) {
    if (item.op === 'split') {
      for (const sec of item.sections || []) {
        if (sec?.ref) {
          map.set(sec.ref, {
            itemId: item.id,
            op: 'split',
            kind: 'section',
            title: sec.title || sec.ref,
          });
        }
      }
    } else if (item.op === 'add' && item.ref) {
      map.set(item.ref, {
        itemId: item.id,
        op: 'add',
        kind: item.kind || 'note',
        title: item.title || item.ref,
        url: item.url || null,
        in_text: !!item.in_text,
      });
    }
  }
  return map;
}

// Returns Map<itemId, Set<dependencyItemId>> where unchecking any dependency
// disables/skips the dependent item (e.g., a `link` pointing to an added card
// or split section).
export function proposalDependencies(proposal) {
  const defined = proposalDefinedRefs(proposal);
  const deps = new Map();
  for (const item of proposal?.items || []) {
    const req = new Set();
    if (item.op === 'link') {
      for (const token of [item.from, item.to]) {
        const def = defined.get(token);
        if (def && def.itemId !== item.id) req.add(def.itemId);
      }
    }
    deps.set(item.id, req);
  }
  return deps;
}

export function proposalEffectiveState(proposal, chosenMap, board) {
  const items = proposal?.items || [];
  const deps = proposalDependencies(proposal);
  const defined = proposalDefinedRefs(proposal);

  const isChosen = (id) => (chosenMap && Object.hasOwn(chosenMap, id) ? !!chosenMap[id] : true);
  const disabled = new Set();
  const effectiveChecked = new Set();

  for (const item of items) {
    const reqs = deps.get(item.id);
    let depUnchecked = false;
    for (const d of reqs || []) {
      if (!isChosen(d)) {
        depUnchecked = true;
        break;
      }
    }
    if (depUnchecked) {
      disabled.add(item.id);
    } else if (isChosen(item.id)) {
      effectiveChecked.add(item.id);
    }
  }

  const skipIds = items.filter((item) => !effectiveChecked.has(item.id)).map((item) => item.id);

  // Count distinct source<->section links that will exist for newly added/linked
  // sources once the checked items are applied.
  const kindOf = (token) => {
    if (defined.has(token)) return defined.get(token).kind;
    return board?.cards?.[token]?.kind || null;
  };
  const pairKeys = new Set();
  for (const item of items) {
    if (!effectiveChecked.has(item.id) || item.op !== 'link') continue;
    const kf = kindOf(item.from);
    const kt = kindOf(item.to);
    if (kf === 'source' && kt === 'section') pairKeys.add(`${item.from}\0${item.to}`);
    else if (kt === 'source' && kf === 'section') pairKeys.add(`${item.to}\0${item.from}`);
  }

  return {
    disabled,
    effectiveChecked,
    skipIds,
    selectedCount: effectiveChecked.size,
    analyzableCount: pairKeys.size,
  };
}

const KIND_LABELS = {
  section: 'Раздел',
  note: 'Заметка',
  source: 'Источник',
  cut: 'Вырезанный кусок',
};

export function describeProposalItem(item, proposal, titleOf) {
  const defined = proposalDefinedRefs(proposal);
  const resolveTitle = (token) => {
    if (!token) return '';
    if (defined.has(token)) return defined.get(token).title;
    return (typeof titleOf === 'function' ? titleOf(token) : token) || token;
  };

  if (item.op === 'split') {
    const secs = item.sections || [];
    const titles = secs.map((s) => s.title || s.ref).join(' · ');
    return {
      title: `Разложить «${resolveTitle(item.card)}» (${secs.length})`,
      subtitle: titles,
      origin: null,
    };
  }
  if (item.op === 'add') {
    const kindLabel = KIND_LABELS[item.kind] || item.kind || 'Карточка';
    let origin = null;
    if (item.kind === 'source' && item.url) {
      origin = item.in_text ? 'из текста' : 'нашёл агент';
    }
    let host = '';
    if (item.url) {
      try {
        host = new URL(item.url).hostname;
      } catch {
        host = item.url;
      }
    }
    const subtitleParts = [kindLabel];
    if (host) subtitleParts.push(host);
    return {
      title: item.title || item.ref || kindLabel,
      subtitle: subtitleParts.join(' · '),
      origin,
    };
  }
  if (item.op === 'link') {
    return {
      title: `Связать: ${resolveTitle(item.from)} → ${resolveTitle(item.to)}`,
      subtitle: 'Относится к',
      origin: null,
    };
  }
  if (item.op === 'order') {
    const spine = (item.spine || []).map(resolveTitle).join(' → ');
    return {
      title: 'Обновить порядок разделов',
      subtitle: spine,
      origin: null,
    };
  }
  return { title: item.op || 'Действие', subtitle: '', origin: null };
}

// Resolve real (card, section) pairs to analyze after POST /api/board/chat/apply.
export function resolveCreatedPairsForAnalysis(proposal, skipIds, createdMap, boardAfter) {
  const skip = new Set(skipIds || []);
  const mapToken = (token) => (createdMap && Object.hasOwn(createdMap, token) ? createdMap[token] : token);
  const out = [];
  const seen = new Set();

  for (const item of proposal?.items || []) {
    if (skip.has(item.id) || item.op !== 'link') continue;
    const fromId = mapToken(item.from);
    const toId = mapToken(item.to);
    const a = boardAfter?.cards?.[fromId];
    const b = boardAfter?.cards?.[toId];
    if (!a || !b) continue;
    let pair = null;
    if (a.kind === 'source' && b.kind === 'section') pair = { card: fromId, section: toId };
    else if (b.kind === 'source' && a.kind === 'section') pair = { card: toId, section: fromId };
    if (pair) {
      const key = `${pair.card}\0${pair.section}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(pair);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Floating chat & bubble placement (screen coordinates, keeping card visible)
// ---------------------------------------------------------------------------

function clamp(n, min, max) {
  return Math.max(min, Math.min(Math.max(min, max), n));
}

function rectsOverlap(a, b, margin = 0) {
  return (
    a.left < b.right + margin &&
    a.right > b.left - margin &&
    a.top < b.bottom + margin &&
    a.bottom > b.top - margin
  );
}

// Compute floating chat screen position pinned near `anchorScreen` while
// avoiding covering `avoidRect` (the discussed card). Returns `{ left, top, needsPan }`.
export function placeFloatingChat(anchorScreen, avoidRect, refRects, chatSize, stageRect, pad = 8) {
  const w = Math.max(1, chatSize?.width || 404);
  const h = Math.max(1, chatSize?.height || 438);
  const stage = stageRect || { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 };
  const minX = stage.left + pad;
  const maxX = Math.max(minX, stage.right - w - pad);
  const minY = stage.top + pad;
  const maxY = Math.max(minY, stage.bottom - h - pad);
  const gap = 14;

  const anchor = anchorScreen || { x: stage.right - w - pad, y: stage.top + 80 };
  const raw = [{ x: anchor.x, y: anchor.y }];
  if (avoidRect) {
    raw.push(
      { x: avoidRect.right + gap, y: avoidRect.top },
      { x: avoidRect.left - w - gap, y: avoidRect.top },
      { x: avoidRect.left, y: avoidRect.bottom + gap },
      { x: avoidRect.left, y: avoidRect.top - h - gap },
      { x: stage.right - w - pad, y: stage.bottom - h - pad },
      { x: stage.left + pad, y: stage.bottom - h - pad },
      { x: stage.right - w - pad, y: stage.top + pad },
      { x: stage.left + pad, y: stage.top + pad },
    );
  }

  const clamped = raw.map((p) => ({
    left: Math.round(clamp(p.x, minX, maxX)),
    top: Math.round(clamp(p.y, minY, maxY)),
  }));

  const refs = (refRects || []).filter(Boolean);
  const valid = clamped.filter((p) => {
    if (!avoidRect) return true;
    const box = { left: p.left, top: p.top, right: p.left + w, bottom: p.top + h };
    return !rectsOverlap(box, avoidRect, 8);
  });

  if (valid.length > 0) {
    valid.sort((p, q) => {
      const boxP = { left: p.left, top: p.top, right: p.left + w, bottom: p.top + h };
      const boxQ = { left: q.left, top: q.top, right: q.left + w, bottom: q.top + h };
      const hitsP = refs.filter((r) => rectsOverlap(boxP, r, 6)).length;
      const hitsQ = refs.filter((r) => rectsOverlap(boxQ, r, 6)).length;
      return hitsP - hitsQ;
    });
    return { left: valid[0].left, top: valid[0].top, needsPan: false };
  }

  // Not enough space around the card (e.g. narrow 390px viewport): anchor chat
  // at bottom and signal caller to pan/fit the discussed card above the chat.
  return {
    left: Math.round(clamp(anchor.x, minX, maxX)),
    top: Math.round(maxY),
    needsPan: !!avoidRect,
  };
}

export function placeBubble(anchorLocal, bubbleSize, planeSize, pad = 10) {
  const bw = Math.max(1, bubbleSize?.width || 130);
  const bh = Math.max(1, bubbleSize?.height || 34);
  const pw = Math.max(1, planeSize?.width || 800);
  const ph = Math.max(1, planeSize?.height || 600);
  const ax = anchorLocal?.x ?? pw - bw - pad;
  const ay = anchorLocal?.y ?? 70;
  return {
    left: Math.round(clamp(ax, pad, pw - bw - pad)),
    top: Math.round(clamp(ay, 56, ph - bh - 56)),
  };
}
