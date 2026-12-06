// The source stays in CodeMirror. Lezer supplies UTF-16 ranges for presentation.
import {parser, GFM, TreeFragment} from './vendor/lezer-markdown-1.8.1.mjs';
import {singleChange} from './review.mjs';

const markdown = parser.configure(GFM);
const styles = {
  StrongEmphasis:'md-bold', Emphasis:'md-italic', Strikethrough:'md-strike',
  InlineCode:'md-code', CodeText:'md-code', CodeBlock:'md-code', CodeInfo:'md-language',
  EmphasisMark:'md-syntax', StrikethroughMark:'md-syntax', CodeMark:'md-syntax',
  LinkMark:'md-syntax', QuoteMark:'md-syntax md-quote-bar', Blockquote:'md-quote',
  HorizontalRule:'md-syntax md-rule', TableHeader:'md-bold'
};

// Only materialize decorations near the visible lines, including the enclosing
// block when the viewport starts in the middle of a list or a code fence.
export function decorateMarkdown(tree, text, from, to, mark, table) {
  tree.iterate({from, to, enter(ref) {
    const {name} = ref;
    let start = ref.from, end = ref.to, style = styles[name];
    if (/^(ATX|Setext)Heading[1-6]$/.test(name)) style = 'md-heading md-h' + name.slice(-1);
    if (name === 'HeaderMark') {
      style = 'md-syntax';
      if (start === ref.node.parent.from && /[ \t]/.test(text[end] || '')) end++;
    }
    if (name === 'Escape') { end = start + 1; style = 'md-syntax'; }
    if (name === 'ListMark' && !/\d/.test(text[start])) {
      const task = ref.node.nextSibling?.name === 'Task';
      style = task ? 'md-syntax' : 'md-syntax md-bullet';
    }
    if (name === 'TaskMarker') style = 'md-syntax ' + (text[start + 1] === ' ' ? 'md-unchecked' : 'md-checked');
    if (name === 'Link' || name === 'Image') {
      const node = ref.node, labelEnd = node.getChildren('LinkMark')[1], url = node.getChild('URL');
      // Unresolved shortcut reference labels can be ordinary bracketed prose.
      if (labelEnd && url) {
        mark(start, node.firstChild.to, 'md-syntax');
        mark(node.firstChild.to, labelEnd.from, 'md-link', text.slice(url.from,url.to));
        mark(labelEnd.from, end, 'md-syntax');
      } else return false;
    }
    if (name === 'LinkMark' && /^(Link|Image)$/.test(ref.node.parent.name)) return;
    if (name === 'URL' && !/^(Link|Image)$/.test(ref.node.parent.name)) {
      mark(start, end, 'md-link', text.slice(start,end));
    }
    if (name === 'Table' && ref.node.parent.name === 'Document') table(ref.node);
    if (style) mark(Math.max(from,start), Math.min(to,end), style);
  }});
}

export function liveMarkdown(cm) {
  let text = '', tree = markdown.parse(''), fragments = [];
  let enabled = true, review = [], marks = [], tables = [], exposed = null;
  let first = -1, last = -1;
  function clear() {
    if (exposed) exposed.clear();
    exposed = null;
    for (const m of marks) m.clear();
    for (const t of tables) t.marker?.clear();
    marks = []; tables = [];
  }
  function refreshTables() {
    if (!tables.length) return;
    const a = cm.indexFromPos(cm.getCursor('from')), b = cm.indexFromPos(cm.getCursor('to'));
    for (const t of tables) {
      const editing = (cm.hasFocus() || a !== b) && a <= t.node.to && b >= t.node.from;
      const reviewing = review.some(r => r.start <= t.node.to && r.start + r.after.length >= t.node.from);
      if (editing || reviewing) {
        t.marker?.clear(); t.marker = null;
      } else if (!t.marker?.find()) {
        const node = t.node;
        const widget = document.createElement('span');
        widget.className = 'md-table-widget';
        widget.innerHTML = MD.render(text.slice(node.from,node.to));
        const rows = node.getChildren('TableHeader').concat(node.getChildren('TableRow'));
        widget.onmousedown = e => {
          const cell = e.target.closest('td,th');
          if (!cell) return;
          e.preventDefault();
          const row = rows[cell.parentElement.rowIndex];
          if (!row) return;
          const pipes = row.getChildren('TableDelimiter');
          const i = cell.cellIndex - (pipes[0]?.from === row.from ? 0 : 1);
          let offset = pipes[i]?.to ?? row.from;
          while (text[offset] === ' ') offset++;
          cm.operation(() => {
            t.marker?.clear(); t.marker = null;
            cm.setCursor(cm.posFromIndex(offset)); cm.focus();
          });
        };
        widget.onclick = e => e.preventDefault();
        t.marker = cm.markText(cm.posFromIndex(node.from), cm.posFromIndex(node.to),
          {replacedWith:widget, clearOnEnter:true, handleMouseEvents:true});
      }
    }
  }
  function exposeCaret() {
    if (exposed) { exposed.clear(); exposed = null; }
    if (!enabled || !cm.hasFocus() || cm.somethingSelected()) return;
    const pos = cm.getCursor();
    const syntax = cm.findMarksAt(pos).find(m => m.className?.includes('md-syntax'));
    const range = syntax?.find();
    if (range) exposed = cm.markText(range.from, range.to, {className:'md-caret-source'});
  }
  function draw() {
    const viewport = cm.getViewport();
    first = Math.max(0, viewport.from - 12);
    last = Math.min(cm.lineCount(), Math.max(viewport.to, viewport.from + 1) + 12);
    cm.operation(() => {
      clear();
      if (!enabled) return;
      const from = cm.indexFromPos({line:first,ch:0});
      const to = cm.indexFromPos({line:last,ch:0});
      decorateMarkdown(tree, text, from, to, (a,b,className,href) => {
        if (a >= b) return;
        const attributes = /^(https?:\/\/|mailto:)/i.test(href || '') ? {'data-md-link':href, title:href} : undefined;
        marks.push(cm.markText(cm.posFromIndex(a), cm.posFromIndex(b), {className, attributes}));
      }, node => tables.push({node, marker:null}));
      refreshTables(); exposeCaret();
    });
  }
  cm.on('viewportChange', (_, a, b) => { if (a < first || b > last) draw(); });
  function cursor() { cm.operation(() => { refreshTables(); exposeCaret(); }); }
  cm.on('cursorActivity', cursor);
  cm.on('focus', cursor);
  cm.on('blur', cursor);
  cm.getWrapperElement().addEventListener('click', e => {
    const link = e.target.closest('[data-md-link]');
    if (link && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      window.open(link.dataset.mdLink, '_blank', 'noopener,noreferrer');
    }
  });
  return {
    update(value, groups) {
      review = groups;
      if (text === value) { cm.operation(refreshTables); return; }
      const edit = singleChange(text, value);
      fragments = TreeFragment.applyChanges(fragments, [{
        fromA:edit.start, toA:edit.start + edit.before.length,
        fromB:edit.start, toB:edit.start + edit.after.length
      }]);
      text = value;
      tree = markdown.parse(text, fragments);
      fragments = TreeFragment.addTree(tree);
      draw();
    },
    setSource(source) { enabled = !source; draw(); }
  };
}
