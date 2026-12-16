// Index only lines that survived budgeting in a newer tool result. Merely
// asking for a file is not evidence that the model has seen its full text.
function validLines(block) {
  if (!Number.isSafeInteger(block.startLine) || !Number.isSafeInteger(block.endLine) ||
    typeof block.content !== 'string' || block.partialLine) return null;
  const lines = block.content.split('\n');
  return lines.length === block.endLine - block.startLine + 1 ? lines : null;
}

function uncovered(lines, offset, seen) {
  const segments = [];
  let overlap = 0;
  for (const [i, text] of lines.entries()) {
    const n = i + offset;
    if (seen.get(n) === text) { overlap++; continue; }
    let block = segments.at(-1);
    if (block?.endLine === n - 1) {
      block.content += '\n' + text;
      block.endLine = n;
    } else {
      block = { startLine: n, endLine: n, content: text };
      segments.push(block);
    }
  }
  return { segments, overlap };
}

export function omitVisibleLines(data, visible) {
  const seen = visible.get(data.path);
  if (!seen) return data;
  const lines = validLines(data);
  if (!lines) return data;
  const { segments, overlap } = uncovered(lines, data.startLine, seen);
  if (!overlap || segments.length > 8) return data;
  const note = { ok: true, path: data.path, totalLines: data.totalLines, overlapLines: overlap };
  if (data.truncated) Object.assign(note, { truncated: true, nextStartLine: data.nextStartLine });
  if (!segments.length) return { ...note, omitted: 'duplicates' };
  if (segments.length === 1) return { ...note, ...segments[0] };
  return { ...note, segments };
}

export function rememberVisibleLines(visible, data) {
  if (!data?.path || !data.ok) return;
  const seen = visible.get(data.path) ?? new Map();
  for (const block of data.segments ?? [data]) {
    const lines = validLines(block);
    if (!lines) continue;
    for (const [i, text] of lines.entries()) {
      const n = block.startLine + i;
      if (!seen.has(n)) seen.set(n, text);
    }
  }
  if (seen.size) visible.set(data.path, seen);
}
