import assert from 'node:assert/strict';
import test from 'node:test';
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
  proposalDependencies,
  proposalEffectiveState,
  describeProposalItem,
  resolveCreatedPairsForAnalysis,
  placeFloatingChat,
  placeBubble,
} from './board-chat.mjs';

test('refs deduplicate, serialize strictly to contract BoardRef shape, and resolve labels/ids', () => {
  const cardRef = { type: 'card', id: 's1', label: 'Раздел 1' };
  const exRef = { type: 'excerpt', id: 's1', text: 'фрагмент', start: 4, end: 12, label: 'Цитата' };
  const anRef = { type: 'analysis', card: 'src1', section: 's1', label: 'Разбор' };
  const docRef = { type: 'document', label: 'Сплошной текст' };

  let refs = addRefUnique([], cardRef);
  refs = addRefUnique(refs, { type: 'card', id: 's1', label: 'Другая подпись' });
  assert.equal(refs.length, 1);

  refs = addRefUnique(refs, exRef);
  refs = addRefUnique(refs, anRef);
  refs = addRefUnique(refs, docRef);
  assert.equal(refs.length, 4);

  assert.deepEqual(refs.map(toApiRef), [
    { type: 'card', id: 's1' },
    { type: 'excerpt', id: 's1', text: 'фрагмент', start: 4, end: 12 },
    { type: 'analysis', card: 'src1', section: 's1' },
    { type: 'document' },
  ]);
  assert.deepEqual(refCardIds(refs), ['s1', 'src1']);
  assert.equal(refLabel({ type: 'card', id: 's1' }, (id) => `Название ${id}`), 'Название s1');

  const replaced = replaceEntryRef(refs, refKey(cardRef), { type: 'card', id: 's2', label: 'Раздел 2' });
  assert.equal(replaced.some((r) => r.type === 'card' && r.id === 's1'), false);
  assert.equal(replaced.some((r) => r.type === 'card' && r.id === 's2'), true);
  assert.equal(removeRefAt(replaced, 0).length, replaced.length - 1);
});

test('stripProposalBlock removes kupu-board fences while preserving agent prose', () => {
  const raw = 'Разделил черновик на два раздела.\n\n```kupu-board\n{"title":"План","actions":[]}\n```\n\nПроверьте пункты.';
  assert.equal(stripProposalBlock(raw), 'Разделил черновик на два раздела.\n\nПроверьте пункты.');
});

test('quickPromptsForContext adapts to analysis, section, and empty board refs', () => {
  const board = { cards: { s1: { kind: 'section' }, src1: { kind: 'source' } } };
  assert.ok(quickPromptsForContext([], board).includes('Разложи на разделы'));
  assert.equal(quickPromptsForContext([{ type: 'analysis', card: 'src1', section: 's1' }], board)[0], 'Что с этим спорит?');
  assert.equal(quickPromptsForContext([{ type: 'card', id: 'src1' }], board)[0], 'Поищи источники');
});

test('proposalDependencies and proposalEffectiveState disable dependent links, track skipIds, and count analyzable sources', () => {
  const board = { cards: { c1: { kind: 'section' } } };
  const proposal = {
    id: 'p1',
    title: 'Разложить и вытащить источники',
    state: 'proposed',
    items: [
      { id: 'i1', op: 'split', card: 'c1', sections: [{ ref: 's1', line: 1, starts: 'a', title: 'Часть 1' }, { ref: 's2', line: 5, starts: 'b', title: 'Часть 2' }] },
      { id: 'i2', op: 'add', ref: 'src1', kind: 'source', title: 'Архив', url: 'https://example.org/a', in_text: true },
      { id: 'i3', op: 'add', ref: 'src2', kind: 'source', title: 'Статья', url: 'https://example.org/b', in_text: false },
      { id: 'i4', op: 'link', from: 'src1', to: 's1' },
      { id: 'i5', op: 'link', from: 'src2', to: 's2' },
    ],
  };

  const deps = proposalDependencies(proposal);
  assert.deepEqual([...deps.get('i4')].sort(), ['i1', 'i2']);
  assert.deepEqual([...deps.get('i5')].sort(), ['i1', 'i3']);

  const allOn = proposalEffectiveState(proposal, {}, board);
  assert.deepEqual(allOn.skipIds, []);
  assert.equal(allOn.analyzableCount, 2);
  assert.equal(allOn.selectedCount, 5);

  // Unchecking src1 automatically disables and skips link i4!
  const skipSrc1 = proposalEffectiveState(proposal, { i2: false }, board);
  assert.equal(skipSrc1.disabled.has('i4'), true);
  assert.deepEqual(skipSrc1.skipIds, ['i2', 'i4']);
  assert.equal(skipSrc1.analyzableCount, 1);

  // Descriptions include origin ("из текста" vs "нашёл агент").
  assert.equal(describeProposalItem(proposal.items[1], proposal).origin, 'из текста');
  assert.equal(describeProposalItem(proposal.items[2], proposal).origin, 'нашёл агент');
  assert.match(describeProposalItem(proposal.items[3], proposal).title, /Архив → Часть 1/);

  // Resolve real post-apply pairs for analysis.
  const created = { s1: 'part-1', s2: 'part-2', src2: 'source-2' };
  const boardAfter = {
    cards: {
      'part-1': { kind: 'section' },
      'part-2': { kind: 'section' },
      'source-2': { kind: 'source' },
    },
  };
  assert.deepEqual(resolveCreatedPairsForAnalysis(proposal, skipSrc1.skipIds, created, boardAfter), [
    { card: 'source-2', section: 'part-2' },
  ]);
});

test('placeFloatingChat keeps discussed card visible and signals needsPan on narrow viewports', () => {
  const stage = { left: 0, top: 62, right: 1440, bottom: 900, width: 1440, height: 838 };
  const avoidCard = { left: 400, top: 260, right: 700, bottom: 406 };
  const pos = placeFloatingChat({ x: 450, y: 280 }, avoidCard, [avoidCard], { width: 404, height: 438 }, stage);
  assert.equal(pos.needsPan, false);
  const box = { left: pos.left, top: pos.top, right: pos.left + 404, bottom: pos.top + 438 };
  const overlap = box.left < avoidCard.right && box.right > avoidCard.left && box.top < avoidCard.bottom && box.bottom > avoidCard.top;
  assert.equal(overlap, false, 'floating chat must not cover discussed card on desktop');

  const mobileStage = { left: 0, top: 58, right: 390, bottom: 844, width: 390, height: 786 };
  const mobileCard = { left: 45, top: 420, right: 345, bottom: 566 };
  const mobilePos = placeFloatingChat({ x: 45, y: 420 }, mobileCard, [mobileCard], { width: 374, height: 420 }, mobileStage);
  assert.equal(mobilePos.left >= 8 && mobilePos.left + 374 <= 382, true);
  assert.equal(mobilePos.top >= 66 && mobilePos.top + 420 <= 836, true);

  const bPos = placeBubble({ x: -50, y: 10 }, { width: 140, height: 34 }, { width: 390, height: 786 });
  assert.equal(bPos.left, 10);
  assert.equal(bPos.top, 56);
});
