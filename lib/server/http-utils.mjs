import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { HttpError } from '../core/documents.mjs';

const MAX_REQUEST = 6 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

export const requestBodies = new WeakMap();
export const requestChecks = new WeakMap();
export const responseRedactors = new WeakMap();

async function readRequestBytes(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST) throw new HttpError(400, '上传请求不能超过 6 MB。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJsonBody(payload) {
  try {
    const parsed = JSON.parse(payload.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new HttpError(400, '请求不是有效的 JSON 对象。');
  }
}

export async function readJson(request, { allowEmpty = false } = {}) {
  requestChecks.get(request)?.();
  if (requestBodies.has(request)) return requestBodies.get(request);
  if (allowEmpty && !request.headers['transfer-encoding']
    && Number(request.headers['content-length'] ?? 0) === 0) return {};
  if (!/^application\/json(?:;|$)/iu.test(request.headers['content-type'] ?? '')) {
    throw new HttpError(400, '请使用 application/json 提交数据。');
  }
  const payload = await readRequestBytes(request);
  const parsed = allowEmpty && payload.length === 0 ? {} : parseJsonBody(payload);
  requestChecks.get(request)?.();
  requestBodies.set(request, parsed);
  return parsed;
}

export function respond(response, status, body, contentType = 'application/json; charset=utf-8', headers = {}) {
  if (contentType.startsWith('application/json') && body && typeof body === 'object' && !Buffer.isBuffer(body)) {
    body = responseRedactors.get(response)?.(body) ?? body;
  }
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  response.writeHead(status, { 'Content-Type': contentType, 'Content-Length': bytes.length, 'Cache-Control': 'no-store', ...headers });
  response.end(bytes);
}

export function requireLocalExecutionRequest(request, server) {
  let target;
  try { target = new URL(`http://${request.headers.host}`); }
  catch { throw new HttpError(403, '请从本机工作台查看或操作代码执行。'); }
  const address = server.address();
  if (!address || typeof address !== 'object' || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
    || target.username || target.password || target.pathname !== '/' || target.search || target.hash
    || Number(target.port || 80) !== address.port || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) {
    throw new HttpError(403, '请从本机工作台查看或操作代码执行。');
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, '请从本机工作台发起代码执行操作。');
  }
}

export function dataFields(body, fields) {
  if (Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) {
    throw new HttpError(400, '变更请求字段无效，请刷新当前输入版本后重试。');
  }
  return body;
}

/** Load local dotenv values without dependencies, never overriding process variables. */
export async function loadEnv(filename) {
  let contents;
  try { contents = await readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const line of contents.split(/\r?\n/u)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/u, '').trim();
    process.env[match[1]] = value;
  }
}

export async function serveStatic({ request, response, url, publicDir }) {
  const method = request.method ?? 'GET';
  if (!['GET', 'HEAD'].includes(method)) throw new HttpError(405, '静态文件仅支持读取。');
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { throw new HttpError(400, '网址编码无效。'); }
  if (pathname.includes('\0')) throw new HttpError(400, '文件路径无效。');
  const file = path.resolve(publicDir, `.${pathname === '/' ? '/index.html' : pathname}`);
  const relative = path.relative(publicDir, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new HttpError(403, '不可访问此文件。');
  let info;
  try { info = await stat(file); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new HttpError(404, '未找到该页面。'); throw error; }
  if (!info.isFile()) throw new HttpError(404, '未找到该页面。');
  const body = await readFile(file);
  if (method === 'HEAD') {
    response.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': body.length });
    return response.end();
  }
  return respond(response, 200, body, MIME[path.extname(file)] ?? 'application/octet-stream');
}
