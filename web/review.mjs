// Ranges use UTF-16 offsets, the same units as textarea.selectionStart.
// Word-level patches keep merging and rebasing precise.
const tokens = text => text.match(/[\p{L}\p{N}\p{M}_]+|[^\S\n]+|\n|[^\s]/gu) || [];

export function changes(before, after) {
  if (before === after) return [];
  const parts = globalThis.Diff.diffArrays(tokens(before), tokens(after), { timeout: 80, maxEditLength: 1600 });
  if (!parts) return [singleChange(before, after)];
  const result = [];
  let pos = 0, change = null;
  for (const part of parts) {
    const text = part.value.join('');
    if (part.added || part.removed) {
      if (!change) result.push(change = { start: pos, before: '', after: '' });
      if (part.removed) change.before += text;
      else { change.after += text; pos += text.length; }
    } else {
      change = null;
      pos += text.length;
    }
  }
  return result;
}

// Review nearby patches together, carrying unchanged words in both versions.
// Blank lines and new Markdown block items keep independent passages separate.
export function reviewGroups(text, pending) {
  const groups = [];
  let group;
  for (const [index, mark] of pending.entries()) {
    const gap = group && text.slice(group.start + group.after.length, mark.start);
    if (!group || /\n[ \t]*(?:\n|(?:[-*+]|\d+[.)]|#{1,6}|>)\s)/u.test(gap)) {
      group = { ...mark, first:index, count:1 };
      groups.push(group);
    } else {
      group.before += gap + mark.before;
      group.after += gap + mark.after;
      group.count++;
    }
  }
  return groups;
}

// A keystroke, paste, or wholesale rewrite can be described by one splice.
export function singleChange(a, b) {
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  return { start, before: a.slice(start, endA), after: b.slice(start, endB) };
}

export function revert(text, mark) {
  return text.slice(0, mark.start) + mark.before + text.slice(mark.start + mark.after.length);
}

export function baseline(text, pending) {
  return pending.reduceRight(revert, text);
}

// Typing across a mark takes ownership of it. Typing beside it keeps it reviewable.
export function rebase(pending, edit) {
  const end = edit.start + edit.before.length;
  return pending.flatMap(mark => {
    if (mark.start >= end) return [{ ...mark, start: mark.start + edit.after.length - edit.before.length }];
    if (mark.start + mark.after.length <= edit.start) return [mark];
    return [];
  });
}

function sourceRanges(edits) {
  let shift = 0;
  return edits.map(edit => {
    const start = edit.start - shift;
    shift += edit.after.length - edit.before.length;
    return { ...edit, start };
  });
}

// Map remote replacements onto the draft. Overlapping edits need a human choice.
export function merge(base, draft, disk) {
  if (base === draft || draft === disk) return disk;
  const local = sourceRanges(changes(base, draft));
  const remote = sourceRanges(changes(base, disk));
  let result = draft;
  for (const r of remote.reverse()) {
    let start = r.start, alreadyApplied = false;
    for (const l of local) {
      if (l.start === r.start && l.before === r.before && l.after === r.after) { alreadyApplied = true; break; }
      if (!l.before && !r.before && l.start === r.start) return null;
      if (l.start + l.before.length <= r.start) start += l.after.length - l.before.length;
      else if (l.start < r.start + r.before.length) return null;
    }
    if (!alreadyApplied) result = result.slice(0, start) + r.after + result.slice(start + r.before.length);
  }
  return result;
}
