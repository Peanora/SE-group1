import path from 'node:path';

export function normalizeWritePath(raw) {
  return String(raw ?? '').trim().replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '');
}

export function normalizeWriteScope(paths) {
  return Array.isArray(paths) && paths.length ? paths.map(normalizeWritePath) : null;
}

export function isWithinWriteScope(target, paths) {
  return paths.some(entry => {
    const prefix = entry.replace(/\/+$/u, '');
    if (!prefix) return false;
    const directory = entry.endsWith('/') || !path.posix.extname(prefix);
    return target === prefix || (directory && target.startsWith(`${prefix}/`));
  });
}

