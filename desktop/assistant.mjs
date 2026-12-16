import { BrowserWindow, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { digest, within } from '../lib/agentic/workspace/library.mjs';
import { previewAsset, previewUrl, isolatedSite } from '../lib/agentic/assistant/browser.mjs';
import { safePath } from '../lib/agentic/assistant/files.mjs';

const windows = new Set();
async function preview({ files, path: name }) {
  const assets = new Map(files.map(([file, base64]) => [file, Buffer.from(base64, 'base64')]));
  const win = new BrowserWindow({
    title: '成果预览 · Taskflow',
    width: 1260,
    height: 860,
    minWidth: 360,
    minHeight: 360,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      partition: 'taskflow-artifact-' + randomUUID(),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  });
  const wc = win.webContents,
    ses = wc.session;
  windows.add(win);
  win.on('closed', () => {
    windows.delete(win);
    assets.clear();
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event, url) => {
    if (!url.startsWith(isolatedSite + '/')) event.preventDefault();
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  ses.on('will-download', (event) => event.preventDefault());
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, cb) =>
    cb({ cancel: !details.url.startsWith(isolatedSite + '/') && !details.url.startsWith('data:image/') }),
  );
  try {
    ses.protocol.handle('https', (request) => {
      const asset = previewAsset(assets, request.url);
      if (!asset || request.method !== 'GET') return new Response(null, { status: 404 });
      return new Response(asset.body, { headers: { ...asset.headers, 'Content-Type': asset.contentType } });
    });
    await win.loadURL(previewUrl(name));
    win.show();
    return true;
  } catch (error) {
    win.destroy();
    throw error;
  }
}

async function exportAsset({ main, root, home }, { name, content, hash }) {
  safePath(name);
  const response = await dialog.showSaveDialog(main, { title: '导出核对过的成果', defaultPath: name });
  if (response.canceled || !response.filePath) return null;
  const parent = await realpath(path.dirname(response.filePath));
  if (within(await realpath(home), parent) || (root && within(await realpath(root), parent)))
    throw Error('请另存到输入目录和工作台数据目录之外。');
  const target = path.join(parent, safePath(path.basename(response.filePath)));
  if (path.extname(target).toLowerCase() !== path.extname(name).toLowerCase())
    throw Error('导出请保留原文件扩展名。');
  const bytes = Buffer.from(content, 'base64');
  if (digest(bytes) !== hash) throw Error('导出内容发生变化。');
  try {
    await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') throw Error('同名文件已存在，请使用新文件名。');
    throw err;
  }
  if (digest(await readFile(target)) !== hash) throw Error('导出后复验失败。');
  return target;
}
export async function handleAssistant(ctx) {
  const { action, root, callHost } = ctx;
  if (!action.projectId || (action.projectId === '_new' && action.verb !== 'brief')) throw Error('请先保存会话。');
  if (
    ['brief', 'estimate', 'start', 'prepareDevelopment'].includes(action.verb) &&
    (action.folder || '') !== (root || '')
  )
    throw Error('关联的工作目录已变化，请重新确认。');
  const result = await callHost({ assistant: { root, action } });
  if (action.verb === 'export') return exportAsset(ctx, result);
  if (action.verb === 'preview') return preview(result);
  return result;
}
