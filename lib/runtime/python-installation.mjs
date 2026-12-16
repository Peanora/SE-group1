import path from 'node:path';
import { lstat, realpath, readdir } from 'node:fs/promises';

// Never resolve interpreters via a repository, PATH, model arguments or a shell.
// MXC must grant an extra read root only for a dedicated CPython installation.
async function windowsPython() {
  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'),
    process.env.ProgramFiles,
  ];
  for (const base of roots) {
    if (!base || !path.isAbsolute(base)) continue;
    const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
    const versions = entries.filter((f) => f.isDirectory() && /^Python3(?:9|1\d)$/iu.test(f.name));
    versions.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
    for (const item of versions) {
      const home = path.join(base, item.name);
      try {
        const exe = path.join(home, 'python.exe');
        if (path.relative(exe, await realpath(exe)) || !(await lstat(exe)).isFile()) continue;
        if (!(await lstat(path.join(home, 'Lib', 'os.py'))).isFile()) continue;
        return exe;
      } catch {
        /* Another installation may be usable. */
      }
    }
  }
}

export async function installedPython() {
  if (process.platform === 'win32') return windowsPython();
  if (process.platform !== 'darwin') return;
  for (const prefix of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
    const exe = await realpath(path.join(prefix, 'python3')).catch(() => '');
    if (/^\/(?:opt\/homebrew|usr|Library\/Frameworks\/Python\.framework)\/.*\/python3(?:\.\d+)?$/u.test(exe))
      return exe;
  }
}
