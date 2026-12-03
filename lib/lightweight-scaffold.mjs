const app = `import { readFile } from 'node:fs/promises';

const indexPage = new URL('../public/index.html', import.meta.url);
const assets = new Map([
  ['/', { file: indexPage, contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: indexPage, contentType: 'text/html; charset=utf-8' }],
]);

// The platform owns HTTP, process startup and shutdown. Add business routes to
// handle, register exact static asset URLs above, and use the supplied
// databasePath for SQLite if the application needs storage.
export async function createApp({ databasePath } = {}) {
  return {
    async handle({ method, path, headers, body }) {
      const pathname = path.split('?', 1)[0];
      const asset = assets.get(pathname);
      if (asset && (method === 'GET' || method === 'HEAD')) {
        try {
          const content = await readFile(asset.file);
          return {
            status: 200,
            headers: { 'content-type': asset.contentType },
            body: method === 'HEAD' ? '' : content,
          };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: method === 'HEAD' ? '' : 'Not found',
      };
    },
  };
}
`;

const page = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Web 应用</title>
</head>
<body>
  <main></main>
</body>
</html>
`;

/** Proposal-owned files handed to the developer before the first coding call. */
export function lightweightStarterFiles() {
  return [
    { path: 'src/app.mjs', content: app },
    { path: 'public/index.html', content: page },
  ];
}
