import assert from 'node:assert/strict';
import test from 'node:test';
import Diff from './vendor/diff-8.0.4.min.js';
import { reviewGroups, changes, rebase, revert, baseline, merge, singleChange } from './review.mjs';

globalThis.Diff = Diff;

test('independent replacements keep their original words and UTF-16 positions', () => {
  const old = '🌱 У моста тихо. В доме тепло.';
  const next = '🌱 У моста пусто. В доме светло.';
  const edits = changes(old, next);
  assert.deepEqual(edits.map(e => e.after), ['пусто', 'светло']);
  assert.equal(baseline(next, edits), old);
  assert.equal(revert(next, edits[1]), '🌱 У моста пусто. В доме тепло.');
});

test('a deletion at EOF remains reversible', () => {
  const edits = changes('Текст\nХвост', 'Текст');
  assert.deepEqual(edits, [{start:5, before:'\nХвост', after:''}]);
  assert.equal(revert('Текст', edits[0]), 'Текст\nХвост');
});

test('typing beside an edit moves its anchor, typing across it takes ownership', () => {
  const edits = changes('Тихий день', 'Ясный день');
  const shifted = rebase(edits, singleChange('Ясный день', '🌤 Ясный день'));
  assert.equal(revert('🌤 Ясный день', shifted[0]), '🌤 Тихий день');
  assert.deepEqual(rebase(edits, singleChange('Ясный день', 'Яркий день')), []);
});

test('disjoint draft and disk edits merge in either order', () => {
  const base = 'На реке лёд. В доме тепло.';
  const draft = base.replace('реке', 'озере');
  const disk = base.replace('тепло', 'тихо');
  assert.equal(merge(base, draft, disk), 'На озере лёд. В доме тихо.');
  assert.equal(merge(base, disk, draft), merge(base, draft, disk));
  assert.equal(merge(base, draft, draft), draft);
});

test('overlapping edits and competing insertions need a choice', () => {
  assert.equal(merge('один дом', 'новый дом', 'старый дом'), null);
  assert.equal(merge('дом', 'белый дом', 'синий дом'), null);
});

test('subsequent disk edits keep earlier accepted and pending decisions', () => {
  const edits = changes('A B C D', 'X B Y D');
  const acceptedFirst = baseline('X B Y D', [edits[1]]);
  assert.equal(baseline('X B Z D!', changes(acceptedFirst, 'X B Z D!')), 'X B C D');
});

test('a paragraph rewrite is a single reversible review decision', () => {
  const before = '🌿 Серый дом у старого леса.\nВ доме тихо.';
  const after = '🌿 Новый дом у дальнего леса.\nВ доме светло.';
  const patches = changes(before, after);
  assert.ok(patches.length > 1);
  const [group] = reviewGroups(after, patches);
  assert.equal(group.first, 0);
  assert.equal(group.count, patches.length);
  assert.equal(group.start, '🌿 '.length);
  assert.equal(group.after, 'Новый дом у дальнего леса.\nВ доме светло');
  assert.equal(revert(after, group), before);
});

test('paragraphs and Markdown list items can be reviewed independently', () => {
  for (const separator of ['\n\n', '\n  \n', '\n- ', '\n2. ']) {
    const before = 'Белый дом' + separator + 'Старый сад';
    const after = 'Синий двор' + separator + 'Тихий лес';
    const groups = reviewGroups(after, changes(before, after));
    assert.equal(groups.length, 2);
    assert.equal(groups[1].first, groups[0].count);
    assert.equal(revert(after, groups[0]), 'Белый дом' + separator + 'Тихий лес');
    assert.equal(baseline(after, groups), before);
  }
});

test('rolling back a group preserves a local edit between agent patches', () => {
  const base = 'Старый дом тих';
  const disk = 'Новый дом пуст';
  const draft = 'Новый двор пуст';
  const pending = rebase(changes(base, disk), singleChange(disk, draft));
  const [group] = reviewGroups(draft, pending);
  assert.equal(revert(draft, group), 'Старый двор тих');
});

test('deletions can be grouped without losing their original insertion points', () => {
  const before = 'Уже очень тихий и совсем пустой двор.';
  const after = 'Уже тихий и пустой двор.';
  const groups = reviewGroups(after, changes(before, after));
  assert.equal(groups.length, 1);
  assert.equal(revert(after, groups[0]), before);
});
