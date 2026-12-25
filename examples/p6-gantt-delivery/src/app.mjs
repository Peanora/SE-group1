import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const publicRoot = path.resolve(
  fileURLToPath(new URL('../public/', import.meta.url)),
);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};
const reply = (status, body, type = 'text/plain; charset=utf-8') => ({
  status,
  headers: { 'content-type': type, 'cache-control': 'no-store' },
  body,
});

export async function createApp({ databasePath } = {}) {
  void databasePath;
  return {
    async handle(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return reply(405, 'Method not allowed');
      let pathname;
      try {
        pathname = new URL(request.path, 'http://localhost').pathname;
        pathname = decodeURIComponent(pathname);
      } catch {
        return reply(400, 'Invalid path');
      }
      if (pathname === '/') pathname = '/index.html';
      if (pathname.includes('\\') || pathname.split('/').includes('..'))
        return reply(404, 'Not found');
      const extension = path.extname(pathname);
      if (!Object.hasOwn(types, extension)) return reply(404, 'Not found');
      const target = path.resolve(publicRoot, `.${pathname}`);
      if (!target.startsWith(publicRoot + path.sep))
        return reply(404, 'Not found');
      try {
        const body = await readFile(target, 'utf8');
        if (Buffer.byteLength(body) > 262144)
          return reply(500, 'Asset too large');
        return reply(
          200,
          request.method === 'HEAD' ? '' : body,
          types[extension],
        );
      } catch {
        return reply(404, 'Not found');
      }
    },
    close() {},
  };
}
