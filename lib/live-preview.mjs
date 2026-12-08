import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readWebArchiveEntries } from './web-archive.mjs';

const activePreviews = new Map();
const VENDOR_THREE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'vendor/three');

export async function startLivePreview({ dataDir, runId, zipBytes }) {
  const existing = activePreviews.get(runId);
  if (existing) return { url: existing.url, reused: true };

  const safeRunId = String(runId || 'preview').replace(/[^a-zA-Z0-9._-]/g, '_');
  const previewDir = path.join(dataDir, 'live-previews', safeRunId);
  await fs.rm(previewDir, { recursive: true, force: true });
  await fs.mkdir(previewDir, { recursive: true });

  const { entries } = readWebArchiveEntries(Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes));
  for (const [relativePath, entry] of entries.entries()) {
    const destPath = path.join(previewDir, ...relativePath.split('/'));
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.writeFile(destPath, entry.content, 'utf8');
  }

  const appModuleUrl = `${pathToFileURL(path.join(previewDir, 'src', 'app.mjs')).href}?t=${Date.now()}`;
  const mod = await import(appModuleUrl);
  if (typeof mod.createApp !== 'function') {
    throw new Error('交付包 src/app.mjs 缺少 createApp 导出，无法预览。');
  }

  const app = await mod.createApp({ databasePath: path.join(previewDir, 'preview.sqlite') });
  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = req.url || '/';
      const pathname = new URL(reqUrl, 'http://127.0.0.1').pathname;
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/vendor/three/')) {
        const fileName = path.basename(pathname);
        const vendorPath = path.join(VENDOR_THREE_DIR, fileName);
        if (vendorPath.startsWith(VENDOR_THREE_DIR)) {
          try {
            const data = await fs.readFile(vendorPath);
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
            return res.end(req.method === 'HEAD' ? undefined : data);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
        }
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join('; ') : String(v ?? '');
      }
      const out = await app.handle({ method: req.method || 'GET', path: reqUrl, headers, body });
      res.writeHead(out.status || 200, out.headers || {});
      res.end(req.method === 'HEAD' ? undefined : (out.body ?? ''));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/`;
  activePreviews.set(runId, { server, app, url });
  return { url, reused: false };
}

export async function stopAllLivePreviews() {
  for (const [, entry] of activePreviews) {
    try { entry.server.close(); } catch {}
    try { await entry.app?.close?.(); } catch {}
  }
  activePreviews.clear();
}
