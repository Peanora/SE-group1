import path from 'node:path';
import { createZip } from '../../core/zip.mjs';
import { digest } from '../workspace/library.mjs';
import { requireEvidence } from './ledger.mjs';
import { decoded, rowsFor } from './files.mjs';
import { currentFiles } from './tools.mjs';
import { pageVersion } from './browser.mjs';

function previewContent(item, body) {
  if (item.check.mime) return { url: 'data:' + item.check.mime + ';base64,' + body.toString('base64') };
  const value = decoded(item.path, body);
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const data = { text: text.slice(0, 200000), truncated: text.length > 200000 };
  const table = /\.(?:csv|tsv)$/iu.test(item.path)
    ? [{ name: item.path, rows: rowsFor(item.path, value) }]
    : undefined;
  const sheets = Array.isArray(value) ? value : table;
  if (sheets) {
    data.sheets = sheets.map(({ name, rows }) => ({
      name,
      count: rows.length,
      rows: rows.slice(0, 110).map((row) => row.slice(0, 24).map((cell) => String(cell).slice(0, 420))),
    }));
    data.truncated ||= sheets.some(
      (s) => s.rows.length > 110 || s.rows.some((row) => row.length > 24 || row.some((c) => c.length > 420)),
    );
  }
  return data;
}

export function createAssetAccess(ledger) {
  function asset(turn, a) {
    if (a.verb === 'script') {
      const source = turn.runSources?.[a.codeHash];
      if (typeof source === 'string' && digest(source) === a.codeHash) return { text: source };
      const item = turn.calculations.find((c) => c.codeHash === a.codeHash);
      if (!item || digest(item.script) !== item.codeHash) throw Error('找不到指定计算记录。');
      return { text: item.script };
    }
    if (a.verb === 'shot') {
      const item = turn.pages.flatMap((p) => p.checks).find((c) => c.image.id === a.fileId)?.image;
      return { url: 'data:image/png;base64,' + ledger.read(turn, item).toString('base64') };
    }
    if (a.verb === 'site') {
      const files = currentFiles({ ledger, turn });
      if (!files.size) throw Error('本轮没有文件。');
      return {
        path: a.path,
        files: [...files].map(([name, body]) => [name, body.toString('base64')]),
      };
    }
    if (a.verb === 'artifact') {
      const item =
        turn.files.find((f) => f.id === a.fileId) ??
        turn.workersLog.flatMap((job) => job.files ?? []).find((f) => f.id === a.fileId);
      const body = ledger.read(turn, item);
      return previewContent(item, body);
    }
    requireEvidence(turn);
    return delivery(turn, a);
  }
  function delivery(turn, a) {
    const files = currentFiles({ ledger, turn });
    for (const page of turn.pages) {
      if (page.version !== pageVersion(files) || pageWidths(page) !== '1280,390')
        throw Error('网页与验收凭据不一致。');
      for (const screen of page.checks) ledger.read(turn, screen.image);
    }
    if (!files.size) throw Error('本轮没有文件。');
    if (a.verb === 'preview') {
      const version = pageVersion(files);
      const page = turn.pages.find((p) => p.path === a.path && p.version === version);
      if (!page) throw Error('页面版本没有浏览器凭据。');
      return { path: page.path, files: [...files].map(([name, body]) => [name, body.toString('base64')]) };
    }
    const item = a.fileId && turn.files.find((f) => f.id === a.fileId);
    if (a.fileId && (!item || ledger.latest([turn]).get(item.path).item.id !== a.fileId))
      throw Error('请选择该轮的最终文件。');
    const body = item
      ? ledger.read(turn, item)
      : createZip([...files].map(([name, content]) => ({ name, content })));
    return {
      name: item ? path.basename(item.path) : 'Taskflow-' + turn.id.slice(0, 8) + '.zip',
      hash: digest(body),
      content: body.toString('base64'),
    };
  }

  return asset;
}
function pageWidths(page) {
  return page.checks.map((s) => s.width).join(',');
}
