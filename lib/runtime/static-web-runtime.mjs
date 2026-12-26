import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WEB_CSP } from './web-protocol.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const THREE_VENDOR_PREFIX = '/vendor/three/';

export function resolveLocalThreeVendorDir() {
  const dir = path.join(REPO_ROOT, 'node_modules', 'three');
  return existsSync(path.join(dir, 'build', 'three.module.js')) ? dir : null;
}

const IMPORTMAP_SCRIPT_RE = /<script\b[^>]*\btype=["']importmap["'][^>]*>([\s\S]*?)<\/script>/giu;

function buildResponseCsp(baseCsp, ext, body) {
  if (ext !== '.html') return baseCsp;
  const html = body.toString('utf8');
  const hashes = [];
  for (const match of html.matchAll(IMPORTMAP_SCRIPT_RE)) {
    const hash = createHash('sha256').update(match[1], 'utf8').digest('base64');
    hashes.push(`'sha256-${hash}'`);
  }
  let csp = baseCsp;
  if (hashes.length || html.includes(THREE_VENDOR_PREFIX)) {
    csp = csp.replace("img-src 'self'", "img-src 'self' data: blob:");
  }
  if (hashes.length) {
    csp = csp.replace("script-src 'self'", `script-src 'self' ${hashes.join(' ')}`);
  }
  return csp;
}

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
  '.hdr': 'application/octet-stream',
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

  const threeVendorDir = resolveLocalThreeVendorDir();

  const serveVendorThree = async (rawUrlPath) => {
    if (!threeVendorDir) return null;
    const pathname = decodeURIComponent(String(rawUrlPath || '/').split('?')[0]);
    if (!pathname.startsWith(THREE_VENDOR_PREFIX)) return null;
    const subPath = pathname.slice(THREE_VENDOR_PREFIX.length);
    const candidate = resolveSafeStaticFile(threeVendorDir, subPath);
    if (!candidate) return { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('Forbidden') };
    const info = await stat(candidate).catch(() => null);
    if (!info?.isFile()) return { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: Buffer.from('Not Found') };
    const ext = path.extname(candidate).toLowerCase();
    const body = await readFile(candidate);
    return {
      status: 200,
      headers: { 'content-type': MIME_TYPES[ext] || 'application/octet-stream', 'content-length': String(body.length) },
      body,
    };
  };

  const servePath = async (reqPath) => {
    const vendorHit = await serveVendorThree(reqPath);
    if (vendorHit) return vendorHit;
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
      ext,
      headers: {
        'content-type': MIME_TYPES[ext] || 'application/octet-stream',
        'content-length': String(body.length),
      },
      body,
    };
  };

  const server = http.createServer(async (req, res) => {
    const out = await servePath(req.url || '/');
    res.setHeader('Content-Security-Policy', buildResponseCsp(csp, out.ext, out.body));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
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
