import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { injectDesignInspectorHtml } from './preview-inspector.mjs';

const MAX_ENTRIES = 12;
const MAX_SINGLE_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_BYTES = 24 * 1024 * 1024;

const MIME_BY_EXT = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.jfif', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.tsv', 'text/tab-separated-values; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.wasm', 'application/wasm'],
]);

const PREVIEW_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "connect-src 'self' data: blob:",
  "object-src 'none'",
  "form-action 'self'",
].join('; ');

function mimeFor(filePath) {
  return MIME_BY_EXT.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';
}

function normalizeRel(raw) {
  return String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

function encodeRelPath(rel) {
  return normalizeRel(rel)
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function decodeRelPath(raw) {
  try {
    return raw
      .split('/')
      .filter(Boolean)
      .map(decodeURIComponent)
      .join('/');
  } catch {
    return null;
  }
}

function sendBytes(res, method, contentType, body) {
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': PREVIEW_CSP,
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function sendStatus(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

async function resolveDiskAsset(entry, relPath) {
  const full = await entry.locate(entry.rootDir, relPath);
  const info = await lstat(full);
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_ASSET_BYTES) return null;
  const body = await readFile(full);
  return { contentType: mimeFor(relPath), body };
}

function resolveRoute(entries, pathname) {
  const single = /^\/p\/([a-f0-9]{32})$/.exec(pathname);
  if (single) {
    const entry = entries.get(single[1]);
    return entry?.kind === 'html' ? { kind: 'mem', contentType: 'text/html; charset=utf-8', body: entry.html } : null;
  }
  const site = /^\/s\/([a-f0-9]{32})\/(.+)$/.exec(pathname);
  if (site) {
    const entry = entries.get(site[1]);
    const rel = decodeRelPath(site[2]);
    if (entry?.kind !== 'site' || !rel) return null;
    const body = entry.files.get(rel);
    return body ? { kind: 'mem', contentType: mimeFor(rel), body } : null;
  }
  const disk = /^\/d\/([a-f0-9]{32})\/(.+)$/.exec(pathname);
  if (disk) {
    const entry = entries.get(disk[1]);
    const rel = decodeRelPath(disk[2]);
    if (entry?.kind !== 'disk' || !rel) return null;
    return { kind: 'disk', entry, rel };
  }
  return null;
}

/**
 * Ephemeral cross-origin loopback server exclusively for interactive HTML
 * preview inside the desktop right-side workbench. Running on its own port
 * isolates previewed pages from the main desktop origin, prevents inheriting
 * desktop.html's strict script-src 'self' CSP, and serves full untruncated
 * HTML plus sibling assets (JS/CSS/JSON/images).
 */
export function createHtmlPreviewServer() {
  const entries = new Map();
  let server = null;
  let baseUrl = '';

  function remember(entry) {
    const id = randomBytes(16).toString('hex');
    entries.set(id, entry);
    while (entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
    }
    return id;
  }

  async function handleRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendStatus(res, 405, 'Method Not Allowed');
      return;
    }
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const inspectNonce = parsedUrl.searchParams.get('__tf_inspect') || '';
    const wantsInspector = /^[a-f0-9]{16,64}$/u.test(inspectNonce);
    const resolved = resolveRoute(entries, pathname);
    if (!resolved) {
      sendStatus(res, 404, 'Not Found');
      return;
    }
    const maybeInject = (contentType, body) => (
      wantsInspector && contentType.startsWith('text/html')
        ? injectDesignInspectorHtml(body, inspectNonce)
        : body
    );
    if (resolved.kind === 'mem') {
      sendBytes(res, req.method, resolved.contentType, maybeInject(resolved.contentType, resolved.body));
      return;
    }
    try {
      const asset = await resolveDiskAsset(resolved.entry, resolved.rel);
      if (!asset) {
        sendStatus(res, 404, 'Not Found');
        return;
      }
      sendBytes(res, req.method, asset.contentType, maybeInject(asset.contentType, asset.body));
    } catch {
      sendStatus(res, 404, 'Not Found');
    }
  }

  async function ensureStarted() {
    if (baseUrl) return baseUrl;
    server = http.createServer((req, res) => {
      void handleRequest(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    return baseUrl;
  }

  async function stage(rawHtml) {
    const html = typeof rawHtml === 'string' ? rawHtml : '';
    if (Buffer.byteLength(html, 'utf8') > MAX_SINGLE_BYTES) {
      throw Error('HTML 文件过大，超过 16 MB 预览上限');
    }
    const urlBase = await ensureStarted();
    const id = remember({ kind: 'html', html });
    return { url: `${urlBase}/p/${id}` };
  }

  async function stageSite(filesList, entryPath) {
    const files = new Map();
    for (const [name, base64] of filesList) {
      const norm = normalizeRel(name);
      if (norm) files.set(norm, Buffer.from(base64, 'base64'));
    }
    const target = normalizeRel(entryPath);
    if (!target || !files.has(target)) throw Error('找不到要预览的网页文件');
    const urlBase = await ensureStarted();
    const id = remember({ kind: 'site', files });
    return { url: `${urlBase}/s/${id}/${encodeRelPath(target)}` };
  }

  async function stageDiskDir(rootDir, entryPath, locateFn) {
    const target = normalizeRel(entryPath);
    if (!target) throw Error('请指定有效的网页路径');
    await locateFn(rootDir, target);
    const urlBase = await ensureStarted();
    const id = remember({ kind: 'disk', rootDir, locate: locateFn });
    return { url: `${urlBase}/d/${id}/${encodeRelPath(target)}` };
  }

  function close() {
    entries.clear();
    if (server) {
      server.closeAllConnections?.();
      server.close();
      server = null;
      baseUrl = '';
    }
  }

  return { stage, stageSite, stageDiskDir, close };
}
