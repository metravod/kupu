import assert from 'node:assert/strict';
import test from 'node:test';
import {parser, GFM} from './vendor/lezer-markdown-1.8.1.mjs';
import {decorateMarkdown} from './live-markdown.mjs';

const markdown = parser.configure(GFM);
function decorations(text) {
  const spans = [], tables = [];
  decorateMarkdown(markdown.parse(text), text, 0, text.length,
    (from,to,style,href) => spans.push({value:text.slice(from,to), style, href}),
    node => tables.push(text.slice(node.from,node.to)));
  return {spans, tables};
}

test('markup is concealed only for parsed constructs, with original UTF-16 positions', () => {
  const {spans} = decorations('# Текст\n\n🌿 **важно** и *курсив*, [черновик], 2 * 3.');
  assert.deepEqual(spans.filter(s=>s.style === 'md-syntax').map(s=>s.value), ['# ', '**','**','*','*']);
  assert.ok(spans.some(s=>s.style.includes('md-h1')));
  assert.ok(spans.some(s=>s.style === 'md-bold' && s.value === '**важно**'));
});

test('link label and literal code keep their own rendering boundaries', () => {
  const {spans} = decorations('[сайт](https://example.org) и `**код**`\n\n~~~\n# просто код\n~~~');
  assert.ok(spans.some(s=>s.value === 'сайт' && s.href === 'https://example.org'));
  assert.ok(spans.some(s=>s.value === '](https://example.org)' && s.style === 'md-syntax'));
  assert.ok(spans.some(s=>s.value === '# просто код' && s.style === 'md-code'));
  assert.ok(!spans.some(s=>s.style === 'md-bold' || s.style.includes('md-heading')));
});

test('only Markdown tables become table widgets, and tasks keep distinct states', () => {
  const t = '| А | Б |\n|---|---|\n| 1 | 2 |';
  const {spans,tables} = decorations('- [ ] написать\n- [x] проверить\n\n'+t+'\n\n~~~\n'+t+'\n~~~');
  assert.deepEqual(tables,[t]);
  assert.deepEqual(spans.filter(s=>s.style.includes('checked')).map(s=>s.style), ['md-syntax md-unchecked','md-syntax md-checked']);
});
