// Only decorate the view. All positions and edits still refer to the original Markdown.
export function manuscriptLayout(text) {
  const lines = text.split('\n');
  const headings = [], spaced = new Set();
  let fence = '', previousProse = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence || delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter && delimiter[1][0] === fence[0] &&
               delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = '';
      previousProse = false;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
    if (heading) headings.push({
      line:i, level:heading[1].length, title:(heading[2] || '').replace(/\s+#+\s*$/, '').trim() || heading[1]
    });
    const prose = !!line.trim() && !heading &&
      !/^(?:\s*(?:>|[-+*]\s|\d+[.)]\s|\||(?:[-*_]\s*){3,}$)| {2,}|\t)/.test(line) && !line.includes('|');
    if (previousProse && (prose || (!line.trim() && i < lines.length - 1))) spaced.add(i - 1);
    previousProse = prose;
  }
  return { headings, spaced };
}
