// Test for the markdown renderer used to display agent replies.
//
// The renderer is lifted verbatim from zori's console (web/index.html, between
// its MD markers) into web/md.js, so this test is the guard on that extraction:
// the same cases the console asserts must still pass against the standalone
// file. There is no build step and no browser here — md.js is evaluated as
// text, which also proves it touches no DOM. Run: node web/md.test.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, 'md.js'), 'utf8');
const m = /\/\*MD-START\*\/([\s\S]*?)\/\*MD-END\*\//.exec(src);
if (!m) { console.error('FAIL: MD markers not found in md.js'); process.exit(1); }
if (/document\.|innerHTML|window\./.test(src)) {
  console.error('FAIL: md.js must stay DOM-free so it can be tested as text');
  process.exit(1);
}

const MD = eval(m[1] + '\nMD;');

let failed = 0, passed = 0;
function check(name, input, expect, sourceLines = false) {
  const got = MD.render(input, sourceLines);
  if (got === expect) { passed++; return; }
  failed++;
  console.error(`FAIL ${name}\n  in:   ${JSON.stringify(input)}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(expect)}`);
}
function has(name, input, frag) {
  const got = MD.render(input);
  if (got.includes(frag)) { passed++; return; }
  failed++;
  console.error(`FAIL ${name}\n  in:   ${JSON.stringify(input)}\n  got:  ${JSON.stringify(got)}\n  lack: ${JSON.stringify(got.slice(0, 300))}`);
}

// ---- nothing typed by the model reaches the page as markup --------------
check('escape', '<script>alert(1)</script>',
  '<div class="md"><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></div>');
has('escape in code', '`<b>x</b>`', '<code>&lt;b&gt;x&lt;/b&gt;</code>');
has('no javascript: link', '[click](javascript:alert(1))', 'click');
has('no data: link', '[x](data:text/html,<script>)', 'x');
has('http link is clickable', '[docs](https://example.com)',
  '<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>');
has('bare url autolinked', 'see https://example.com/a.',
  '<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>.');
{
  // A sentinel smuggled in by the model must never expand to kept HTML.
  const out = MD.render('`keepme` \u00000\u0000');
  const hits = out.split('<code>keepme</code>').length - 1;
  if (hits === 1) passed++;
  else { failed++; console.error(`FAIL sentinel smuggle: kept html expanded ${hits} times\n  got: ${JSON.stringify(out)}`); }
}

// ---- url vs. the internal sentinel -------------------------------------
check('code span abutting a url leaves no marker in href',
  'https://a.com`code`',
  '<div class="md"><p><a href="https://a.com" target="_blank" rel="noopener noreferrer">https://a.com</a><code>code</code></p></div>');
{
  const out = MD.render('go https://a.com`x` end');
  if (!out.includes('\u0000')) passed++;
  else { failed++; console.error(`FAIL no NUL in output\n  got: ${JSON.stringify(out)}`); }
}

// ---- the shapes an agent reply actually has -----------------------------
has('heading', '## Заголовок', '<h2>Заголовок</h2>');
has('fenced code kept', '```rust\nfn main() {}\n```', '<code>fn main() {}</code>');
has('list', '- раз\n- два', '<li>');
has('table', '| a | b |\n|---|---|\n| 1 | 2 |', '<table>');
has('blockquote', '> правка', '<blockquote>');
has('bold and italic', '**жирный** *курсив*', '<strong>жирный</strong>');
has('suggestion fence renders as code, not raw html',
  '```suggestion\n<b>текст</b>\n```', '<code>&lt;b&gt;текст&lt;/b&gt;</code>');
// A blank reply renders as nothing at all — no empty wrapper box in the log.
// This is the renderer's own contract (`if (!t.trim()) return ''`), asserted
// here so the extraction from zori cannot quietly change it.
check('empty input is harmless', '', '');
check('whitespace-only input is harmless', '   \n\t \n ', '');
check('manuscript preview separates prose and locates headings by source line',
  'Начало\nПродолжение\n\n~~~md example\n# внутри\n~~~\n  ## Глава ##',
  '<div class="md"><p>Начало<span class="prose-break" aria-hidden="true"></span>Продолжение</p><pre data-lang="md"><code># внутри</code></pre><h2 data-line="6">Глава</h2></div>', true);
{
  // The renderer is fed model output; it must not throw on odd input.
  const odd = ['\t\t\t', '```', '#'.repeat(200), '- '.repeat(500), '|'.repeat(300), '[]( )'];
  for (const s of odd) {
    try { MD.render(s); passed++; }
    catch (e) { failed++; console.error(`FAIL throws on ${JSON.stringify(s.slice(0, 30))}: ${e.message}`); }
  }
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
