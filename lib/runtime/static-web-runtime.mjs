import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { WEB_CSP } from './web-protocol.mjs';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
});

function resolveSafeStaticFile(rootDir, rawUrlPath) {
  const pathname = decodeURIComponent(String(rawUrlPath || '/').split('?')[0]);
  const cleaned = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/u, '');
  const candidate = path.resolve(rootDir, cleaned);
  const rel = path.relative(rootDir, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return candidate;
}

/**
 * Hardened read-only localhost static file server for frontend-spa / web-game archetypes.
 * Works natively without Docker and exposes the same `{ url, request(), stop() }` interface.
 */
export function startStaticWebRuntime(options) {
  return serveStatic(options, WEB_CSP);
}

// External benchmark templates (Radix portals/toasts) dynamically insert CSS.
// Keep the production CSP above, scripts, connections and origin isolation unchanged.
export function startBenchmarkSite(workspace) {
  const csp = WEB_CSP.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");
  return serveStatic({ workspace, staticDir: '.' }, csp);
}

async function serveStatic({ workspace, staticDir = 'public' }, csp) {
  const rootDir = path.resolve(workspace, staticDir);
  const rootStat = await stat(rootDir).catch(() => null);
  if (!rootStat?.isDirectory()) {
    throw new Error(`静态资源目录不存在：${staticDir}`);
  }

  const servePath = async (reqPath) => {
    const filePath = resolveSafeStaticFile(rootDir, reqPath);
    if (!filePath) return { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('Forbidden') };
    let target = filePath;
    let info = await stat(target).catch(() => null);
    if (!info?.isFile()) {
      target = path.join(rootDir, 'index.html');
      info = await stat(target).catch(() => null);
    }
    if (!info?.isFile()) {
      return { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('Not Found') };
    }
    const ext = path.extname(target).toLowerCase();
    const body = await readFile(target);
    return {
      status: 200,
      headers: {
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'content-length': String(body.length),
      },
      body,
    };
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    const out = await servePath(req.url || '/');
    res.writeHead(out.status, out.headers);
    res.end(req.method === 'HEAD' ? undefined : out.body);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const url = `http://localhost:${addr.port}`;
  let stopped = false;

  return {
    url,
    runtimeMode: 'native-static',
    async request({ path: reqPath = '/' } = {}) {
      return servePath(reqPath);
    },
    async stop() {
      if (stopped) return { terminationConfirmed: true, sourceUnchanged: true };
      stopped = true;
      await new Promise(resolve => server.close(() => resolve()));
      return { terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}
