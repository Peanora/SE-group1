import {initHistory,changeHistory,historyOps} from './session-history.mjs';
import { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, session } from 'electron';
import { fork, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { inspectFolder, inspectGitChanges, locate, readAsset, readText, runConsole } from './files.mjs';
import { createHtmlPreviewServer } from './preview-server.mjs';
import { watchRenderer } from './renderer-recovery.mjs';
import { controllerRuntime } from './runtime.mjs';
import { handleMaterials } from './materials.mjs';
import { handleAssistant } from './assistant.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = process.env.TASKFLOW_DESKTOP_HOME || path.join(app.getPath('appData'), 'Taskflow Desktop');
app.setPath('userData', home);
app.setName('Taskflow Desktop');
app.setAppUserModelId('Taskflow.Desktop');
const token = randomBytes(32).toString('hex');
const pending = new Map(),
  permitted = new Set();
const htmlPreview = createHtmlPreviewServer();
let main,
  host,
  origin,
  preferences = { folders: {} },
  quitting = false,
  seq = 0;
const prefFile = path.join(home, 'desktop.json');
let saving = Promise.resolve();
function savePrefs() {
  const task = async () => {
    await writeFile(prefFile + '.new', JSON.stringify(preferences), { mode: 0o600 });
    await rename(prefFile + '.new', prefFile);
  };
  saving = saving.then(task, task);
  return saving;
}
function callHost(data, progress) {
  return new Promise((resolve, reject) => {
    if (!host.connected) return reject(Error('本机控制器已关闭'));
    const id = ++seq;
    pending.set(id, { resolve, reject, progress });
    host.send({ seq: id, ...data });
  });
}
async function installedCodex() {
  if (process.platform !== 'win32' || process.env.EXECUTION_SANDBOX_EXE !== undefined) return;
  const base = path.join(process.env.ProgramFiles, 'WindowsApps');
  let locations = (process.env.PATH ?? '').split(';').filter(Boolean);
  if (process.env.CODEX_APP_RUNTIME_CLI_PATH)
    locations.unshift(path.dirname(process.env.CODEX_APP_RUNTIME_CLI_PATH));
  const getExe = () =>
    locations
      .filter((p) =>
        /^OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(x64|arm64)__2p2nqsd0c76g0\\app\\resources$/i.test(
          path.relative(base, p),
        ),
      )
      .map((p) => path.join(p, 'codex.exe'))
      .find((p) => existsSync(p));
  const found = getExe();
  if (found) return found;
  try {
    const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await promisify(execFile)(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation',
      ],
      { windowsHide: true, timeout: 5000 },
    );
    locations = [path.join(stdout.trim(), 'app', 'resources')];
    return getExe();
  } catch {
    return undefined;
  }
}
async function startController() {
  const execPath = app.isPackaged
    ? await controllerRuntime(process.resourcesPath)
    : process.env.TASKFLOW_NODE || process.env.npm_node_execpath || 'node';
  const codex = await installedCodex();
  const env = { ...process.env };
  if (codex) {
    env.EXECUTION_SANDBOX_EXE = codex;
    env.TASKFLOW_CODEX_EXE ??= codex;
  }
  host = fork(path.join(root, 'desktop', 'host.mjs'), [], { cwd: root, execPath, windowsHide: true, env });
  host.on('message', ({ seq, result, error, delta, terminal }) => {
    if (terminal) {
      if (!main?.isDestroyed() && main) main.webContents.send('desktop-event', { terminal });
      return;
    }
    const waiter = pending.get(seq);
    if (!waiter) return;
    if (delta !== undefined) return waiter.progress?.(delta);
    pending.delete(seq);
    if (error) waiter.reject(Error(error));
    else waiter.resolve(result);
  });
  host.on('error', (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  host.on('exit', () => {
    for (const waiter of pending.values()) waiter.reject(Error('本机控制器已停止'));
    pending.clear();
    if (!quitting) dialog.showErrorBox('Taskflow', '本机控制器意外退出，请重新启动。');
    app.exit(quitting ? 0 : 1);
  });
  return callHost({ start: { token, dataDir: path.join(home, 'projects') } });
}

const safePage = (url) => {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
};
const studioPaths = new Set([
  '/',
  '/index.html',
  '/api-settings.html',
  '/agent-settings.html',
  '/factory.html',
  '/team.html',
]);
const studioPage = (url) => safePage(url) && studioPaths.has(new URL(url).pathname);
function applyWindowTaskbarIcon(win, { iconArg, icoPath }) {
  if (iconArg && typeof win.setIcon === 'function') {
    try {
      win.setIcon(iconArg);
    } catch {
      /* ignore */
    }
  }
  if (process.platform === 'win32' && icoPath && typeof win.setAppDetails === 'function') {
    try {
      win.setAppDetails({
        appId: 'Taskflow.Desktop',
        appIconPath: icoPath,
        appIconIndex: 0,
        relaunchDisplayName: 'HANSER · Taskflow',
      });
    } catch {
      /* ignore */
    }
  }
}

function resolveWindowIcon() {
  const icoSrc = path.join(root, 'public', 'hanser-icon.ico');
  const pngSrc = path.join(root, 'public', 'hanser-icon.png');
  let icoPath = '';
  if (existsSync(icoSrc)) {
    icoPath = icoSrc;
    try {
      mkdirSync(home, { recursive: true });
      const cached = path.join(home, 'hanser-icon.ico');
      copyFileSync(icoSrc, cached);
      icoPath = cached;
    } catch {
      /* fallback to icoSrc */
    }
  }
  if (process.platform === 'win32' && icoPath) {
    return { iconArg: icoPath, icoPath };
  }
  let image = icoPath ? nativeImage.createFromPath(icoPath) : nativeImage.createEmpty();
  if (image.isEmpty() && existsSync(pngSrc)) {
    try {
      image = nativeImage.createFromBuffer(readFileSync(pngSrc));
    } catch {
      /* ignore */
    }
  }
  return { iconArg: image.isEmpty() ? undefined : image, icoPath };
}

function openWindow(relative, primary = false) {
  const winIcon = resolveWindowIcon();
  const win = new BrowserWindow({
    width: primary ? 1440 : 1240,
    height: 910,
    minWidth: primary ? 880 : 760,
    minHeight: 610,
    autoHideMenuBar: true,
    show: false,
    title: 'HANSER · Taskflow Desktop',
    ...(winIcon.iconArg ? { icon: winIcon.iconArg } : {}),
    backgroundColor: preferences.theme === 'dark' ? '#111317' : '#ffffff',
    ...(primary
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay:
            preferences.theme === 'dark'
              ? { color: '#111317', symbolColor: '#e4e8f0', height: 46 }
              : { color: '#ffffff', symbolColor: '#111418', height: 46 },
        }
      : {}),
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      ...(primary ? { preload: path.join(root, 'desktop', 'preload.cjs') } : {}),
    },
  });
  applyWindowTaskbarIcon(win, winIcon);
  const id = win.webContents.id;
  permitted.add(id);
  win.on('closed', () => permitted.delete(id));
  win.webContents.on('will-navigate', (event, url) => {
    if (primary ? !safePage(url) || new URL(url).pathname !== '/desktop.html' : !studioPage(url))
      event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (studioPage(url)) openWindow(new URL(url).pathname + new URL(url).search);
    return { action: 'deny' };
  });
  win.once('ready-to-show', () => {
    applyWindowTaskbarIcon(win, winIcon);
    win.show();
  });
  // Reopen the trusted entry point. Desktop bootstrap restores preferences.selected.
  const load = () => win.loadURL(origin + relative);
  watchRenderer(win, {
    stopping: () => quitting,
    load,
    record: info => {
      const entry = { ...info, primary, electron: process.versions.electron };
      console.warn('Renderer stopped', entry);
      void writeFile(path.join(home, 'last-renderer-crash.json'), JSON.stringify(entry), { mode: 0o600 })
        .catch(() => console.warn('无法保存渲染进程退出记录'));
    },
    prompt: () => dialog.showMessageBox(win, {
      type: 'warning', title: 'HANSER 界面恢复', buttons: ['重新加载界面'],
      message: '工作台界面未能稳定运行，已暂停自动恢复。',
      detail: '后台控制器仍在运行。重新加载只会读取当前状态，不会重新发起开发或批准需求。',
    }),
  });
  load().catch((e) => {
    if (!quitting && e.code !== 'ERR_ABORTED') dialog.showErrorBox('无法打开工作台', e.message);
  });
  return win;
}

function validProjectId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !Object.hasOwn(Object.prototype, id);
}
async function action(event, op, p) {
  if (
    event.sender !== main.webContents ||
    event.senderFrame !== main.webContents.mainFrame ||
    !safePage(event.senderFrame.url) ||
    new URL(event.senderFrame.url).pathname !== '/desktop.html'
  )
    throw Error('非法窗口');
  const id = p.projectId || '_new';
  if (!validProjectId(id)) throw Error('项目标识无效');
  return dispatch(id, op, p);
}
function applyWindowThemeOverlay(theme) {
  if (process.platform !== 'win32' || !main || main.isDestroyed() || typeof main.setTitleBarOverlay !== 'function') return;
  try {
    main.setTitleBarOverlay(
      theme === 'dark'
        ? { color: '#111317', symbolColor: '#e4e8f0' }
        : { color: '#ffffff', symbolColor: '#111418' },
    );
  } catch {
    /* ignore */
  }
}

function sanitizeModelSelection(raw, nested = false) {
  const pick = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const targetId = pick(raw.targetId, 120);
  const model = pick(raw.model, 200);
  const reasoningEffort = pick(raw.reasoningEffort, 20);
  const overrides = !nested && raw.overrides && typeof raw.overrides === 'object'
    ? Object.fromEntries(Object.entries(raw.overrides)
      .filter(([id, value]) => /^(meeting|spec|planning|design_review|coding|api_test|e2e_test|review)$/u.test(id)
        && value && typeof value === 'object')
      .map(([id, value]) => [id, sanitizeModelSelection(value, true)]))
    : {};
  return {
    ...(Object.keys(overrides).length ? { overrides } : {}),
    ...(targetId ? { targetId } : {}),
    ...(raw.executor === 'managed'
      ? { executor: 'managed' }
      : raw.executor === 'native' && ['codex-local', 'cli-agy', 'cli-opencode'].includes(targetId)
        ? { executor: 'native' }
        : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

async function updateDesktopPrefs(p) {
  if (p.theme === 'light' || p.theme === 'dark') {
    preferences.theme = p.theme;
    applyWindowThemeOverlay(p.theme);
  }
  if (Array.isArray(p.pinned)) preferences.pinned = [...new Set(p.pinned.filter(validProjectId))];
  if ([1, 3, 6, 10, 20].includes(p.chatLimit)) preferences.chatLimit = p.chatLimit;
  if (p.modelSelection === null) delete preferences.modelSelection;
  else if (p.modelSelection && typeof p.modelSelection === 'object') {
    preferences.modelSelection = sanitizeModelSelection(p.modelSelection);
  }
  if (p.assistantSelection === null) delete preferences.assistantSelection;
  else if (p.assistantSelection && typeof p.assistantSelection === 'object') {
    preferences.assistantSelection = sanitizeModelSelection(p.assistantSelection);
  }
  await savePrefs();
  return preferences;
}

async function workspaceAction(op, p) {
  if (op === 'pickMaterials') {
    const result = await dialog.showOpenDialog(main, {
      title: '选择原始资料文件夹',
      properties: ['openDirectory'],
      defaultPath: preferences.materialsDir,
    });
    if (!result.canceled) {
      preferences.materialsDir = result.filePaths[0];
      await savePrefs();
    }
    return preferences;
  }
  const root = p.useProject ? preferences.folders[p.projectId || '_new'] : preferences.materialsDir;
  if (!root || p.folder !== root) throw Error('资料位置已改变，请重新选择文件夹。');
  const action = { ...p, selection: sanitizeModelSelection(p.selection || {}) };
  return handleMaterials({ main, root, home, callHost, action });
}
const fsOps = {
  ls: (dir, p) => inspectFolder(dir, p.path),
  read: (dir, p) => readText(dir, p.path),
  readAsset: (dir, p) => readAsset(dir, p.path),
  gitChanges: (dir) => inspectGitChanges(dir),
  console: (dir, p) => runConsole(dir, p.text),
};
const previewOps = {
  stageHtml: (_id, _dir, p) => htmlPreview.stage(p.html),
  stageDiskHtml: (_id, dir, p) => htmlPreview.stageDiskDir(dir, p.path, locate),
  stageSite: async (id, dir, p) => {
    const site = await callHost({ assistant: { root: dir, action: { projectId: id, verb: 'site', id: p.turnId, path: p.path } } });
    return htmlPreview.stageSite(site.files, site.path);
  },
};
async function dispatch(id, op, p) {
  const dir = preferences.folders[id];
  if (op === 'prefs') return preferences;
  if (Object.hasOwn(previewOps, op)) return previewOps[op](id, dir, p);
  if (op === 'assistant') {
    const action = {...p, selection:sanitizeModelSelection(p.selection || {})};
    return handleAssistant({main,root:dir,home,action,callHost});
  }
  if (['pickMaterials', 'workspace'].includes(op)) return workspaceAction(op, p);
  if (op === 'setPrefs') return updateDesktopPrefs(p);
  if (op === 'select') {
    preferences.selected = p.projectId;
    if (p.inherit && preferences.folders._new) {
      await callHost({ cli: { op: 'inherit', owner: id } });
      preferences.folders[id] = preferences.folders._new;
      delete preferences.folders._new;
    }
    await savePrefs();
    return preferences;
  }
  if (historyOps.has(op)) return historyAction(id,op,p);
  if (op === 'cli') return cliAction(id, dir, p);
  if (Object.hasOwn(fsOps, op)) return fsOps[op](dir, p);
  return windowAction(op, p);
}
async function historyAction(id,op,p) {
  if (op === 'pick') {
    const result=await dialog.showOpenDialog(main,{title:'选择项目目录',properties:['openDirectory']});
    if(result.canceled || !result.filePaths.length) return preferences;
    p={path:result.filePaths[0]};
  }
  await changeHistory(preferences,id,op,p,owner=>callHost({historyBusy:owner}));
  await savePrefs();
  return preferences;
}
async function cliAction(owner, dir, p) {
  const { op: verb, key, id, text, cols, rows, model } = p;
  if (!['list', 'refresh', 'open', 'input', 'resize', 'close', 'snapshot'].includes(verb))
    throw Error('未知的 CLI 操作。');
  const cli = { op: verb, owner, key, id, text, cols, rows, ...(typeof model === 'string' && model.trim() ? { model: model.trim() } : {}) };
  if (verb !== 'open') return callHost({ cli });
  if (!dir) throw Error('请先选择项目目录。');
  const { agents } = await callHost({ cli: { op: 'list', owner } });
  const agent = agents.find((item) => item.key === key && item.installed);
  if (!agent) throw Error('没有检测到可用的 CLI。');
  const modelLine = cli.model ? `\n模型：${cli.model}` : '';
  const result = await dialog.showMessageBox(main, {
    type: 'question',
    title: '启动本机 CLI',
    message: '在此目录启动 ' + agent.name + '？',
    detail:
      dir +
      modelLine +
      '\n\n这是独立的交互会话。CLI 使用自己的登录与权限，可读写目录、运行命令并产生模型费用。Taskflow 不会自动发送需求或批准操作。仅在信任此项目时继续。',
    buttons: ['启动会话', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (result.response !== 0) return null;
  if (preferences.folders[owner] !== dir) throw Error('项目目录已更改，请重新选择。');
  return callHost({ cli: { ...cli, dir, confirmed: true } });
}
function windowAction(op, p) {
  if (op === 'notify') {
    if (!main.isFocused() && Notification.isSupported()) {
      const note = new Notification({ title: 'Taskflow', body: String(p.text).slice(0, 140) });
      note.on('click', () => {
        main.show();
        main.focus();
      });
      note.show();
    }
    return;
  }
  if (op === 'studio' || op === 'settings' || op === 'roles' || op === 'mcp') {
    const sub = openWindow(
      op === 'mcp' ? '/factory.html?view=mcp' : op === 'roles'
        ? '/agent-settings.html'
        : op === 'settings'
          ? '/api-settings.html'
          : '/?project=' + encodeURIComponent(p.projectId || ''),
    );
    sub.on('closed', () => {
      if (!main.isDestroyed()) main.webContents.send('desktop-event', { refresh: true });
    });
    return;
  }
  if (['note', 'history', 'ask', 'cancel', 'route', 'impact', 'models', 'modelPlan', 'context', 'nativeState', 'modelActivity', 'nativeSteer'].includes(op)) {
    return callHost({ input: { ...p, op } }, (delta) => {
      if (!main.isDestroyed()) main.webContents.send('desktop-event', { delta, projectId: p.projectId });
    });
  }
  throw Error('不支持的操作');
}
async function boot() {
  await mkdir(home, { recursive: true });
  try {
    preferences = JSON.parse(await readFile(prefFile, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  initHistory(preferences);
  origin = await startController();
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.on('will-download', (_e, item) => item.setSaveDialogOptions({ title: '保存 Taskflow 交付文件' }));
  ses.webRequest.onBeforeSendHeaders({ urls: [origin + '/*'] }, (details, cb) => {
    if (
      !permitted.has(details.webContentsId) ||
      details.frame?.parent ||
      (details.referrer && !safePage(details.referrer))
    )
      return cb({ cancel: true });
    cb({ requestHeaders: { ...details.requestHeaders, 'X-Taskflow-Desktop': token } });
  });
  ipcMain.handle('desktop', async (event, op, p) => {
    try {
      return { value: await action(event, op, p) };
    } catch (err) {
      return { error: err.message };
    }
  });
  main = openWindow('/desktop.html', true);
  main.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (main.webContents.isLoading() || main.webContents.isCrashed()) return app.quit();
    void callHost({ lifecycle: true }).then(
      (cliActive) => {
        if (!main.isDestroyed()) main.webContents.send('desktop-event', { closing: true, cliActive });
      },
      () => app.quit(),
    );
  });

  ipcMain.handle('desktop-close', (event) => {
    if (event.sender === main.webContents && event.senderFrame === main.webContents.mainFrame) app.quit();
  });
}
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on('second-instance', () => {
    main?.restore();
    main?.show();
    main?.focus();
  });
  app.on('before-quit', (e) => {
    if (!host?.connected || quitting) return;
    e.preventDefault();
    quitting = true;
    htmlPreview.close();
    for (const w of BrowserWindow.getAllWindows()) w.destroy();
    void saving.finally(() => {
      if (host.connected) host.send({ stop: true });
    });
    setTimeout(() => {
      if (host.connected) host.kill();
    }, 15000).unref();
  });
  app
    .whenReady()
    .then(boot)
    .catch((e) => {
      dialog.showErrorBox('Taskflow 启动失败', e.message);
      app.quit();
    });
}
