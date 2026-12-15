import { BrowserWindow, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, within } from '../lib/agentic/workspace/library.mjs';

const verbs = new Set([
  'estimate',
  'scan',
  'read',
  'sources',
  'status',
  'list',
  'start',
  'pause',
  'stop',
  'resume',
  'approve',
  'conflicts',
  'outcome',
  'retry',
  'impact',
  'preview',
  'export',
  'thumbnail',
]);
const previews = new Set();

function permitted(root, raw) {
  try {
    const url = new URL(raw);
    return url.protocol === 'file:' && !url.host && within(root, fileURLToPath(url));
  } catch {
    return false;
  }
}

// Never expose the desktop bridge or the authenticated controller session to a publication.
async function viewPublication(index) {
  const dir = path.dirname(index);
  const win = new BrowserWindow({
    title: '作品预览 · Taskflow',
    width: 1280,
    height: 864,
    minWidth: 360,
    minHeight: 460,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      partition: 'publication-' + randomUUID(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  previews.add(win);
  win.on('closed', () => previews.delete(win));
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.session.on('will-download', (event) => event.preventDefault());
  wc.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  wc.session.setPermissionCheckHandler(() => false);
  wc.session.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !permitted(dir, details.url) }));
  try {
    await win.loadFile(index);
    win.show();
  } catch (error) {
    win.destroy();
    throw error;
  }
  return true;
}

async function exportZip({ main, root, home, action }, get) {
  const status = await get({ verb: 'status', runId: action.runId });
  const version = status.versions.find((v) => v.version === action.version);
  if (!version) throw Error('该版本尚未通过交付复验。');
  const choice = await dialog.showSaveDialog(main, {
    title: '导出离线作品 · 请另存到资料目录之外',
    defaultPath: 'Taskflow-' + status.id.slice(0, 8) + '-v' + version.version + '.zip',
    filters: [{ name: '离线作品', extensions: ['zip'] }],
  });
  if (choice.canceled || !choice.filePath) return null;
  const parent = await realpath(path.dirname(choice.filePath));
  if (
    within(root, parent) ||
    within(await realpath(home), parent) ||
    path.extname(choice.filePath).toLowerCase() !== '.zip'
  ) {
    throw Error('请在原始资料和工作台数据目录之外，选择一个新的 ZIP 文件。');
  }
  const payload = await readFile(await get(action));
  if (digest(payload) !== version.hash) throw Error('作品包在导出前发生变化。');
  const file = path.join(parent, path.basename(choice.filePath));
  try {
    await writeFile(file, payload, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') throw Error('同名文件已存在，请换一个名称以保留旧版。');
    throw err;
  }
  if (digest(await readFile(file)) !== version.hash) throw Error('导出文件校验未通过，请另存到可用位置。');
  return file;
}

export async function handleMaterials(context) {
  const { root, callHost, action } = context;
  if (!verbs.has(action.verb)) throw Error('不支持的资料操作。');
  if (action.verb === 'start' && action.modelRoles?.length && !action.estimate)
    throw Error('请先核对本轮模型分工。');
  const get = (command) => callHost({ workspace: { root, action: command } });
  if (action.verb === 'preview') return viewPublication(await get(action));
  if (action.verb === 'export') return exportZip(context, get);
  return get(action);
}
