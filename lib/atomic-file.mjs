import { rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const sharingErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Retry the same staged file only on Windows sharing errors. The first publication can record a terminal outcome after the deadline. */
export async function replaceFileAtomically(source, target, { renameFile = rename, platform = process.platform, deadlineAt = Infinity } = {}) {
  for (let attempt = 0;; attempt++) {
    try { await renameFile(source, target); return; }
    catch (error) {
      const wait = 10 * 2 ** attempt;
      if (platform !== 'win32' || !sharingErrors.has(error?.code) || attempt === 4 || Date.now() + wait >= deadlineAt) throw error;
      await delay(wait);
      if (Date.now() >= deadlineAt) throw error;
    }
  }
}
