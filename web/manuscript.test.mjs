import assert from 'node:assert/strict';
import test from 'node:test';
import {manuscriptLayout} from './manuscript.mjs';

test('adjacent and blank-line-separated paragraphs get a gap while structural blocks stay compact', () => {
  const text = 'Первый абзац.\nВторой абзац.\n\nТретий.\n- пункт\n- пункт\n> цитата\n    код\n| Столбец |\n| --- |';
  assert.deepEqual([...manuscriptLayout(text).spaced], [0, 1]);
});

test('outline tracks source positions and ignores headings in code', () => {
  const {headings, spaced} = manuscriptLayout('# Текст\n\n````md\n# внутри\nодин\nдва\n```\n````\n## Детали ##\n~~~\n# пример\n~~~\n### Конец');
  assert.deepEqual(headings, [
    {line:0,level:1,title:'Текст'}, {line:8,level:2,title:'Детали'}, {line:12,level:3,title:'Конец'}
  ]);
  assert.equal(spaced.size, 0);
});
