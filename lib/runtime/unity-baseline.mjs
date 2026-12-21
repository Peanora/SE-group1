import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';

// Keep the receipt in controller storage. A marker supplied by the repository
// itself cannot establish that Taskflow populated a previously empty directory.
async function receiptPath(directory, root, commit) {
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory()) throw Error('无效的 Unity 目录。');
  const key = createHash('sha256').update(JSON.stringify([
    await realpath(root), String(stat.dev), String(stat.ino), commit,
  ])).digest('hex');
  return path.join(directory, 'unity-baselines', key);
}

async function fingerprint(root, expected) {
  const hash = createHash('sha256');
  const sizes = [];
  async function visit(prefix) {
    for (const name of (await readdir(path.join(root, prefix))).sort()) {
      if (!prefix && name === '.git') continue;
      const relative = path.join(prefix, name);
      const file = path.join(root, relative);
      const stat = await lstat(file);
      const size = stat.isDirectory() ? -1 : stat.size;
      if (expected && expected[sizes.length] !== size) throw Error('Unity 初始目录已变化。');
      sizes.push(size);
      if (stat.isDirectory()) {
        hash.update(JSON.stringify([relative, 'dir']));
        await visit(relative);
      } else if (stat.isFile() && stat.nlink === 1) {
        hash.update(JSON.stringify([relative, stat.size]));
        hash.update(await readFile(file));
      } else throw Error('Unity 初始目录包含链接或特殊文件。');
    }
  }
  await visit('');
  return { sizes, digest: hash.digest('hex') };
}

export async function recordUnityBaseline(directory, root, commit, staged) {
  const file = await receiptPath(directory, root, commit);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(await fingerprint(staged)));
}

export async function matchesUnityBaseline(directory, root, commit) {
  if (!directory) return false;
  try {
    const expected = JSON.parse(await readFile(await receiptPath(directory, root, commit), 'utf8'));
    return expected.digest === (await fingerprint(root, expected.sizes)).digest;
  } catch {
    return false;
  }
}
