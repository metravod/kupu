import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SECTION_WIDTH,
  CARD_WIDTH,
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
  docHash,
  boardHash,
  boardCardHash,
  parseLocationHash,
  linkedSectionsForSource,
  analysisPairsToTrigger,
  buildAnalyzeRequest,
  analysisBadge,
  summarizeCardAnalyses,
  placeAnalysisTooltip,
  humanizeAnalysisError,
  createSaveQueue,
} from './board.mjs';

function sampleBoard() {
  return {
    version: 1,
    customRoot: { kept: true },
    spine: ['intro-1', 'middle-2', 'end-3'],
    cards: {
      'intro-1': { kind: 'section', x: 0, y: 100, extraFlag: 'keep-me' },
      'middle-2': { kind: 'section', x: 400, y: 100 },
      'end-3': { kind: 'section', x: 800, y: 100 },
      'src-1': { kind: 'source', x: 200, y: -80, url: 'https://example.com', meta: 42 },
      'draft-4': { kind: 'section', x: 400, y: 360 },
    },
    links: [
      { from: 'src-1', to: 'intro-1', weight: 7 },
    ],
  };
}

test('cardRect respects variable measured heights and falls back by kind', () => {
  const sizes = new Map([['intro-1', { w: 310, h: 260 }]]);
  const r1 = cardRect('intro-1', { kind: 'section', x: 10, y: 20 }, sizes);
  assert.equal(r1.w, 310);
  assert.equal(r1.h, 260);
  assert.equal(r1.b, 280);
  assert.equal(r1.y, 150);

  const r2 = cardRect('note-1', { kind: 'note', x: 50, y: 60 }, sizes);
  assert.equal(r2.w, CARD_WIDTH);
  assert.ok(r2.h > 0 && r2.h !== 260);
});

test('spineEdgePath and linkEdgePath adapt to variable heights and layouts', () => {
  const tall = cardRect('a', { kind: 'section', x: 0, y: 0 }, { a: { w: SECTION_WIDTH, h: 320 } });
  const short = cardRect('b', { kind: 'section', x: 420, y: 60 }, { b: { w: SECTION_WIDTH, h: 120 } });
  const horiz = spineEdgePath(tall, short);
  assert.ok(horiz.d.startsWith(`M${tall.r} ${tall.y}`));
  assert.equal(horiz.startY, 160);

  const below = cardRect('c', { kind: 'section', x: 20, y: 460 }, { c: { w: SECTION_WIDTH, h: 140 } });
  const vert = spineEdgePath(tall, below);
  assert.ok(vert.d.startsWith(`M${tall.x} ${tall.b}`));

  const noteAbove = cardRect('n', { kind: 'note', x: 40, y: -220 }, { n: { w: CARD_WIDTH, h: 110 } });
  const tether = linkEdgePath(noteAbove, tall);
  assert.ok(tether.startsWith(`M${noteAbove.x} ${noteAbove.b}`));

  // Jumping over an intervening 340px-spaced section routes cleanly over/under.
  const s1 = cardRect('s1', { kind: 'section', x: 0, y: 0 }, { s1: { w: SECTION_WIDTH, h: 180 } });
  const s3 = cardRect('s3', { kind: 'section', x: 680, y: 0 }, { s3: { w: SECTION_WIDTH, h: 180 } });
  const jump = spineEdgePath(s1, s3);
  assert.ok(jump.d.includes('V-32'), 'forward jump over a neighbor card routes above');
});

test('computeFitView fits variable-height cards and collapses order on narrow viewports', () => {
  const b = sampleBoard();
  const sizes = {
    'intro-1': { w: 310, h: 240 },
    'middle-2': { w: 310, h: 180 },
    'end-3': { w: 310, h: 310 },
    'src-1': { w: 268, h: 120 },
    'draft-4': { w: 310, h: 150 },
  };
  const rects = allCardRects(b, sizes);
  const desktop = computeFitView(rects, { width: 1440, height: 900 }, { initial: true, firstId: 'intro-1' });
  assert.ok(desktop.zoom >= 0.7 && desktop.zoom <= 1.12);

  const mobile = computeFitView(rects, { width: 390, height: 700 }, { initial: true, firstId: 'intro-1' });
  assert.equal(mobile.collapseOrder, true);
  assert.ok(mobile.zoom >= 0.9 && mobile.zoom <= 1);
});

test('zoomAround keeps the focal point stationary', () => {
  const v0 = { dx: 100, dy: 50, zoom: 1 };
  const v1 = zoomAround(v0, 1.5, 400, 300);
  const worldBefore = { x: (400 - v0.dx) / v0.zoom, y: (300 - v0.dy) / v0.zoom };
  const worldAfter = { x: (400 - v1.dx) / v1.zoom, y: (300 - v1.dy) / v1.zoom };
  assert.ok(Math.abs(worldBefore.x - worldAfter.x) < 1e-9);
  assert.ok(Math.abs(worldBefore.y - worldAfter.y) < 1e-9);
});

test('revealRect pans when a card is hidden behind the order list or offscreen', () => {
  const r = cardRect('a', { kind: 'section', x: 0, y: 0 }, { a: { w: 310, h: 180 } });
  const hidden = revealRect({ dx: 10, dy: 10, zoom: 1 }, r, { width: 1200, height: 800 }, { orderOpen: true });
  assert.equal(hidden.moved, true);
  const visible = revealRect({ dx: 400, dy: 200, zoom: 1 }, r, { width: 1200, height: 800 }, { orderOpen: true });
  assert.equal(visible.moved, false);
});

test('findFreePosition avoids overlapping variable-height cards', () => {
  const rects = [
    cardRect('a', { kind: 'section', x: 0, y: 0 }, { a: { w: 310, h: 360 } }),
    cardRect('b', { kind: 'note', x: 0, y: 400 }, { b: { w: 268, h: 140 } }),
  ];
  const pos = findFreePosition(rects, 'note', rects[0]);
  const placed = cardRect('new', { kind: 'note', x: pos.x, y: pos.y });
  for (const r of rects) {
    const overlap = placed.l < r.r && placed.r > r.l && placed.t < r.b && placed.b > r.t;
    assert.equal(overlap, false);
  }
});

test('reorderSpine changes only spine order, never card x/y or unknown fields', () => {
  const before = sampleBoard();
  const after = reorderSpine(before, 'intro-1', 2);
  assert.deepEqual(after.spine, ['middle-2', 'end-3', 'intro-1']);
  assert.deepEqual(after.cards['intro-1'], before.cards['intro-1']);
  assert.deepEqual(after.cards['middle-2'], before.cards['middle-2']);
  assert.deepEqual(after.customRoot, { kept: true });
  assert.deepEqual(after.links, [{ from: 'src-1', to: 'intro-1', weight: 7 }]);
  // Original is untouched.
  assert.deepEqual(before.spine, ['intro-1', 'middle-2', 'end-3']);
});

test('moveCard, include/exclude, setCardLinks, changeCardKind, placeUnplacedCard preserve unknown fields', () => {
  let b = sampleBoard();
  b = moveCard(b, 'intro-1', 12.6, 204.2);
  assert.equal(b.cards['intro-1'].x, 13);
  assert.equal(b.cards['intro-1'].y, 204);
  assert.equal(b.cards['intro-1'].extraFlag, 'keep-me');

  b = includeInSpine(b, 'draft-4');
  assert.deepEqual(b.spine, ['intro-1', 'middle-2', 'end-3', 'draft-4']);
  b = excludeFromSpine(b, 'middle-2');
  assert.deepEqual(b.spine, ['intro-1', 'end-3', 'draft-4']);

  b = setCardLinks(b, 'src-1', ['intro-1', 'end-3']);
  assert.deepEqual(b.links, [
    { from: 'src-1', to: 'intro-1', weight: 7 },
    { from: 'src-1', to: 'end-3' },
  ]);

  b = changeCardKind(b, 'end-3', 'note');
  assert.equal(b.cards['end-3'].kind, 'note');
  assert.deepEqual(b.spine, ['intro-1', 'draft-4']);

  b = placeUnplacedCard(b, 'found-9', { kind: 'section', x: 500, y: 20, include: true });
  assert.equal(b.cards['found-9'].kind, 'section');
  assert.ok(b.spine.includes('found-9'));

  b = setCardUrl(b, 'src-1', null);
  assert.equal('url' in b.cards['src-1'], false);
  assert.equal(b.cards['src-1'].meta, 42);
  assert.deepEqual(b.customRoot, { kept: true });
});

test('sliceAssembledText slices by UTF-16 ranges accurately with emoji and Cyrillic', () => {
  const s1 = '## 🌱 Начало\n\nТекст первого раздела.';
  const s2 = '## 🚢 Продолжение\n\nТекст второго раздела.';
  const text = `${s1}\n\n${s2}\n`;
  const ranges = [
    { id: 's1', start: 0, end: s1.length },
    { id: 's2', start: s1.length + 2, end: s1.length + 2 + s2.length },
  ];
  const slices = sliceAssembledText(text, ranges);
  assert.equal(slices.length, 2);
  assert.equal(slices[0].text, s1);
  assert.equal(slices[1].text, s2);
});

test('path, URL, markdown, and hash helpers handle edge cases', () => {
  assert.equal(cardDocPath('.', 'abc-1'), 'cards/abc-1.md');
  assert.equal(cardDocPath('walk', 'abc-1'), 'walk/cards/abc-1.md');
  assert.equal(cardDocPath('dir/walk/', 'abc-1'), 'dir/walk/cards/abc-1.md');
  assert.equal(boardDisplayName('.'), 'Доска');
  assert.equal(boardDisplayName('dir/прогулка'), 'прогулка');
  assert.equal(defaultBoardPathFromDoc('notes/walk.md'), 'notes/walk');

  assert.equal(validateHttpUrl('https://example.com/a?b=1'), null);
  assert.equal(validateHttpUrl('http://localhost:8080'), null);
  assert.equal(validateHttpUrl(''), null);
  assert.ok(validateHttpUrl('javascript:alert(1)'));
  assert.ok(validateHttpUrl('data:text/html,hi'));
  assert.ok(validateHttpUrl('https://example.com/has space'));
  assert.ok(validateHttpUrl('https:///nohost'));

  assert.equal(formatCardMarkdown('Заголовок', 'Текст'), '## Заголовок\n\nТекст\n');
  assert.equal(formatCardMarkdown('Только заголовок', ''), '## Только заголовок\n');

  assert.deepEqual(parseLocationHash(boardHash('dir/прогулка')), { type: 'board', path: 'dir/прогулка' });
  assert.deepEqual(parseLocationHash(boardCardHash('dir/прогулка', 'sec-1')), {
    type: 'card',
    boardPath: 'dir/прогулка',
    cardId: 'sec-1',
  });
  assert.deepEqual(parseLocationHash(docHash('walk.md')), { type: 'doc', path: 'walk.md' });
  assert.equal(parseLocationHash(''), null);
});

test('createSaveQueue runs mutations strictly sequentially and keeps rev chaining even after errors', async () => {
  const queue = createSaveQueue();
  const events = [];
  let rev = '100';

  const p1 = queue.enqueue(async () => {
    events.push(`start:1:${rev}`);
    await new Promise((r) => setTimeout(r, 25));
    rev = '101';
    events.push(`end:1:${rev}`);
    return rev;
  });

  const p2 = queue.enqueue(async () => {
    events.push(`start:2:${rev}`);
    const err = new Error('conflict');
    err.status = 409;
    throw err;
  });

  const p3 = queue.enqueue(async () => {
    events.push(`start:3:${rev}`);
    rev = '102';
    events.push(`end:3:${rev}`);
    return rev;
  });

  assert.equal(queue.busy, true);
  assert.equal(await p1, '101');
  await assert.rejects(p2, { status: 409 });
  assert.equal(await p3, '102');
  assert.equal(queue.busy, false);
  assert.deepEqual(events, ['start:1:100', 'end:1:101', 'start:2:101', 'start:3:101', 'end:3:102']);
});

test('applyWheel pans on plain wheel and zooms on ctrl/meta wheel', () => {
  const v0 = { dx: 100, dy: 200, zoom: 1 };
  const panned = applyWheel(v0, { deltaX: 30, deltaY: 120, ctrlKey: false, metaKey: false, cx: 400, cy: 300 });
  assert.equal(panned.zoom, 1);
  assert.equal(panned.dx, 70);
  assert.equal(panned.dy, 80);

  const zoomed = applyWheel(v0, { deltaX: 0, deltaY: -100, ctrlKey: true, metaKey: false, cx: 400, cy: 300 });
  assert.ok(zoomed.zoom > 1);
  const metaZoomed = applyWheel(v0, { deltaX: 0, deltaY: 100, ctrlKey: false, metaKey: true, cx: 400, cy: 300 });
  assert.ok(metaZoomed.zoom < 1);
});

test('addLink deduplicates, rejects self-links, and preserves unknown fields; hitCard & liveLinkPath support drag-linking', () => {
  const b = sampleBoard();
  // Existing src-1 -> intro-1 must not duplicate.
  assert.equal(addLink(b, 'src-1', 'intro-1'), b);
  // Self-link is ignored.
  assert.equal(addLink(b, 'src-1', 'src-1'), b);
  // New link added cleanly without losing existing link's unknown field.
  const linked = addLink(b, 'src-1', 'middle-2');
  assert.deepEqual(linked.links, [
    { from: 'src-1', to: 'intro-1', weight: 7 },
    { from: 'src-1', to: 'middle-2' },
  ]);

  const rects = allCardRects(b, { 'intro-1': { w: 310, h: 200 }, 'middle-2': { w: 310, h: 160 } });
  const wPt = screenToWorld({ dx: 50, dy: 40, zoom: 2 }, 150, 280, { left: 10, top: 20 });
  assert.deepEqual(wPt, { x: 45, y: 110 });
  const hit = hitCard(rects, 45, 110, 'src-1');
  assert.equal(hit?.id, 'intro-1');
  assert.equal(hitCard(rects, 45, 110, 'intro-1'), null);

  const liveToPoint = liveLinkPath(rects[0], { x: 600, y: 250 });
  assert.ok(liveToPoint.startsWith('M'));
  const liveToCard = liveLinkPath(rects[0], rects[1]);
  assert.equal(liveToCard, linkEdgePath(rects[0], rects[1]));
});

test('attachNewCard applies spine inclusion and links to an existing card id without creating duplicates', () => {
  const b = sampleBoard();
  const withCreated = {
    ...b,
    cards: { ...b.cards, 'fresh-1': { kind: 'section', x: 1200, y: 100 }, 'note-9': { kind: 'note', x: 500, y: 0 } },
  };
  const attachedSection = attachNewCard(withCreated, 'fresh-1', { include: true });
  assert.equal(attachedSection.spine[attachedSection.spine.length - 1], 'fresh-1');
  assert.equal(Object.keys(attachedSection.cards).length, Object.keys(withCreated.cards).length);

  const attachedNote = attachNewCard(attachedSection, 'note-9', { include: true, linkTo: 'intro-1' });
  assert.equal(attachedNote.spine.includes('note-9'), false);
  assert.ok(attachedNote.links.some((l) => l.from === 'note-9' && l.to === 'intro-1'));
});

test('assembledTextFingerprint detects deep edits beyond 240 characters', () => {
  const prefix = 'A'.repeat(300);
  const a = { text: `${prefix} старый хвост`, ranges: [{ id: 's1', start: 0, end: 313 }] };
  const b = { text: `${prefix} новый хвост`, ranges: [{ id: 's1', start: 0, end: 312 }] };
  assert.notEqual(assembledTextFingerprint(a), assembledTextFingerprint(b));
  assert.equal(assembledTextFingerprint(a), assembledTextFingerprint({ ...a }));
});

function assertNoOverlap(board, sizes) {
  const rects = allCardRects(board, sizes);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const overlaps = a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
      assert.equal(overlaps, false, `cards ${a.id} and ${b.id} must not overlap`);
    }
  }
}

test('tidyBoardLayout orders reordered spine rows, places multi-section materials cleanly without overlap, and preserves spine/links/extras', () => {
  const board = {
    version: 1,
    customMeta: 'keep',
    spine: ['s3', 's1', 's4', 's2', 's5'],
    cards: {
      s1: { kind: 'section', x: 0, y: 0, extra: 1 },
      s2: { kind: 'section', x: 340, y: 0 },
      s3: { kind: 'section', x: 680, y: 0 },
      s4: { kind: 'section', x: 1020, y: 0 },
      s5: { kind: 'section', x: 1360, y: 0 },
      mBoth: { kind: 'source', x: 100, y: 20, url: 'https://example.com' },
      mExtra: { kind: 'note', x: 100, y: 20 },
      outsideSec: { kind: 'section', x: 50, y: 50 },
      unlinkedNote: { kind: 'cut', x: 50, y: 50 },
    },
    links: [
      // Material linked to TWO spine sections (s1 at idx 1, s2 at idx 3) -> attached near earliest (s1).
      { from: 'mBoth', to: 's2', tag: 'multi' },
      { from: 'mBoth', to: 's1' },
      { from: 'mExtra', to: 's1' },
    ],
  };
  const sizes = {
    s1: { w: 310, h: 280 },
    s2: { w: 310, h: 160 },
    s3: { w: 310, h: 210 },
    s4: { w: 310, h: 190 },
    s5: { w: 310, h: 240 },
    mBoth: { w: 268, h: 190 },
    mExtra: { w: 268, h: 150 },
    outsideSec: { w: 310, h: 170 },
    unlinkedNote: { w: 268, h: 130 },
  };

  const before = cardPositionsSnapshot(board);
  const tidied = tidyBoardLayout(board, sizes);

  // Spine, links, and unknown fields are strictly preserved.
  assert.deepEqual(tidied.spine, board.spine);
  assert.deepEqual(tidied.links, board.links);
  assert.equal(tidied.customMeta, 'keep');
  assert.equal(tidied.cards.s1.extra, 1);

  // Spine row 0: s3 -> s1 -> s4 left-to-right on the same y; row 1: s2 -> s5 strictly below row 0's deepest material.
  assert.ok(tidied.cards.s3.x < tidied.cards.s1.x && tidied.cards.s1.x < tidied.cards.s4.x);
  assert.equal(tidied.cards.s3.y, tidied.cards.s1.y);
  assert.equal(tidied.cards.s1.y, tidied.cards.s4.y);
  assert.ok(tidied.cards.s2.x < tidied.cards.s5.x);
  assert.equal(tidied.cards.s2.y, tidied.cards.s5.y);
  assert.ok(tidied.cards.s2.y > tidied.cards.mExtra.y + sizes.mExtra.h);

  // Material linked to two sections is placed near its earliest spine section (s1), stacked cleanly with mExtra.
  assert.equal(tidied.cards.mBoth.x, tidied.cards.s1.x);
  assert.ok(tidied.cards.mBoth.y >= tidied.cards.s1.y + sizes.s1.h);
  assert.ok(tidied.cards.mExtra.y >= tidied.cards.mBoth.y + sizes.mBoth.h);

  // Outside-spine section and unlinked material sit separately at the bottom.
  assert.ok(tidied.cards.outsideSec.y > tidied.cards.s5.y + sizes.s5.h);
  assert.equal(tidied.cards.outsideSec.y, tidied.cards.unlinkedNote.y);
  assert.ok(tidied.cards.outsideSec.x < tidied.cards.unlinkedNote.x);

  // Zero overlaps across all variable-height cards.
  assertNoOverlap(tidied, sizes);

  // Undo helpers: restore works while cards haven't moved, refuses once any card moves.
  const after = cardPositionsSnapshot(tidied);
  assert.equal(positionsChanged(before, after), true);
  assert.equal(canRestorePositions(tidied, after), true);
  const restored = restoreCardPositions(tidied, before);
  assert.deepEqual(cardPositionsSnapshot(restored), before);
  const movedOne = moveCard(tidied, 's1', 999, 999);
  assert.equal(canRestorePositions(movedOne, after), false);
});

test('tidyBoardLayout handles an empty spine cleanly without overlap', () => {
  const board = {
    version: 1,
    spine: [],
    cards: {
      secA: { kind: 'section', x: 0, y: 0 },
      note1: { kind: 'note', x: 0, y: 0 },
      src1: { kind: 'source', x: 0, y: 0 },
      cut1: { kind: 'cut', x: 0, y: 0 },
      note2: { kind: 'note', x: 0, y: 0 },
    },
    links: [{ from: 'note1', to: 'secA' }],
  };
  const sizes = {
    secA: { w: 310, h: 220 },
    note1: { w: 268, h: 140 },
    src1: { w: 268, h: 190 },
    cut1: { w: 268, h: 120 },
    note2: { w: 268, h: 160 },
  };
  const tidied = tidyBoardLayout(board, sizes);
  assert.deepEqual(tidied.spine, []);
  assert.deepEqual(tidied.links, board.links);
  assertNoOverlap(tidied, sizes);
  // Second row starts strictly below the tallest card of row 0 (secA = 220px).
  assert.ok(tidied.cards.note2.y >= tidied.cards.secA.y + sizes.secA.h);
});

test('analysisPairsToTrigger fires only on new source-section links or source URL edits, never on open/poll/409 retry', () => {
  const prev = sampleBoard();
  // Add link in reverse direction (section -> source) and a note link (must be ignored).
  const withLinks = {
    ...prev,
    cards: { ...prev.cards, 'note-1': { kind: 'note', x: 0, y: 0 } },
    links: [
      ...prev.links,
      { from: 'middle-2', to: 'src-1' },
      { from: 'note-1', to: 'intro-1' },
    ],
  };
  assert.deepEqual(analysisPairsToTrigger(prev, withLinks, 'link'), [
    { card: 'src-1', section: 'middle-2' },
  ]);
  // Open, poll, move, and 409 retries never auto-trigger analysis.
  assert.deepEqual(analysisPairsToTrigger(prev, withLinks, 'open'), []);
  assert.deepEqual(analysisPairsToTrigger(prev, withLinks, 'poll'), []);
  assert.deepEqual(analysisPairsToTrigger(prev, withLinks, 'link', { isRetry: true }), []);

  // URL change triggers for every linked section in spine order.
  const urlChanged = setCardUrl(withLinks, 'src-1', 'https://example.com/updated');
  assert.deepEqual(analysisPairsToTrigger(withLinks, urlChanged, 'url', { cardId: 'src-1' }), [
    { card: 'src-1', section: 'intro-1' },
    { card: 'src-1', section: 'middle-2' },
  ]);
  // Unchanged URL triggers nothing.
  assert.deepEqual(analysisPairsToTrigger(withLinks, withLinks, 'url', { cardId: 'src-1' }), []);
  assert.deepEqual(linkedSectionsForSource(withLinks, 'src-1'), ['intro-1', 'middle-2']);
});

test('buildAnalyzeRequest defaults to codex and omits model when default/empty', () => {
  const def = buildAnalyzeRequest({ path: 'b', card: 's', section: 'sec', harness: '', model: '' });
  assert.deepEqual(def, { path: 'b', card: 's', section: 'sec', harness: 'codex', force: false });
  assert.equal('model' in def, false);

  const custom = buildAnalyzeRequest({ path: 'b', card: 's', section: 'sec', harness: 'coddy', model: 'm-1', force: true });
  assert.deepEqual(custom, { path: 'b', card: 's', section: 'sec', harness: 'coddy', model: 'm-1', force: true });
});

test('summarizeCardAnalyses prioritizes active work then disputes > adds > supports > none > failed, and keeps partial/stale alongside relation', () => {
  const list = [
    { card: 's', section: 'sec-2', state: 'done', stale: false, read: 'full', relation: 'supports' },
    { card: 's', section: 'sec-1', state: 'done', stale: true, read: 'partial', relation: 'disputes' },
    { card: 's', section: 'sec-3', state: 'done', stale: false, read: 'full', relation: 'adds' },
  ];
  const sum = summarizeCardAnalyses(list, ['sec-1', 'sec-2', 'sec-3']);
  assert.equal(sum.badge.key, 'disputes');
  assert.equal(sum.badge.label, 'Спорит');
  assert.equal(sum.count, 3);
  assert.deepEqual(sum.modifiers.map((m) => m.key), ['partial', 'stale']);

  const withActive = [...list, { card: 's', section: 'sec-4', state: 'running', stale: false, read: null, relation: null }];
  const sumActive = summarizeCardAnalyses(withActive, ['sec-1', 'sec-2', 'sec-3', 'sec-4']);
  assert.equal(sumActive.badge.key, 'running');
  assert.equal(sumActive.badge.label, 'Агент читает');
  assert.equal(sumActive.count, 4);

  const queuedOnly = summarizeCardAnalyses([{ card: 's', section: 'sec-1', state: 'queued', stale: false }]);
  assert.equal(queuedOnly.badge.label, 'В очереди');
  assert.equal(analysisBadge({ state: 'done', relation: 'none' }).label, 'Не относится');
  assert.equal(analysisBadge({ state: 'failed' }).label, 'Не удалось');
});

test('placeAnalysisTooltip never covers linked sections and stays inside the viewport', () => {
  // Mockup scenario: source card sits directly above linked section; tooltip must NOT cover the section below!
  const sourceCard = { left: 500, top: 200, right: 768, bottom: 330 };
  const sectionBelow = { left: 460, top: 360, right: 770, bottom: 560 };
  const tip = { width: 340, height: 150 };
  const vp = { width: 1280, height: 800 };

  const pos1 = placeAnalysisTooltip(sourceCard, [sectionBelow], tip, vp);
  const box1 = { left: pos1.left, top: pos1.top, right: pos1.left + tip.width, bottom: pos1.top + tip.height };
  assert.ok(box1.left >= 10 && box1.right <= vp.width - 10);
  assert.ok(box1.top >= 10 && box1.bottom <= vp.height - 10);
  const overlapsSection1 = box1.left < sectionBelow.right && box1.right > sectionBelow.left && box1.top < sectionBelow.bottom && box1.bottom > sectionBelow.top;
  assert.equal(overlapsSection1, false, 'tooltip must not cover linked section below');

  // Even when source card is near the top edge AND section is below, tooltip moves to the side!
  const topSource = { left: 500, top: 20, right: 768, bottom: 150 };
  const secDirectlyBelow = { left: 480, top: 170, right: 790, bottom: 370 };
  const pos2 = placeAnalysisTooltip(topSource, [secDirectlyBelow], tip, vp);
  const box2 = { left: pos2.left, top: pos2.top, right: pos2.left + tip.width, bottom: pos2.top + tip.height };
  assert.ok(box2.left >= 10 && box2.right <= vp.width - 10);
  assert.ok(box2.top >= 10 && box2.bottom <= vp.height - 10);
  const overlapsSection2 = box2.left < secDirectlyBelow.right && box2.right > secDirectlyBelow.left && box2.top < secDirectlyBelow.bottom && box2.bottom > secDirectlyBelow.top;
  assert.equal(overlapsSection2, false, 'tooltip escapes to side when top is tight and section is below');
});

test('humanizeAnalysisError translates technical failures into concise Russian while keeping raw detail', () => {
  assert.equal(humanizeAnalysisError('local/private/special address rejected: 127.0.0.1').short, 'Адрес ведёт в локальную или закрытую сеть');
  assert.equal(humanizeAnalysisError('unsupported Content-Type: application/pdf').short, 'Неподдерживаемый формат страницы (например, PDF)');
  assert.equal(humanizeAnalysisError('downloading https://x: status 403 Forbidden').short, 'Сайт закрыл доступ к странице');
  assert.equal(humanizeAnalysisError('agent did not return one JSON object').short, 'Агент вернул ответ в неожиданном формате');
  assert.equal(humanizeAnalysisError('raw error text').technical, 'raw error text');
});
