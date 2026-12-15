import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

async function renameWithRetry(from, to) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === 5) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

export function createJournal(directory) {
  const queues = new Map();
  function file(id) {
    if (!/^[\w-]{1,128}$/.test(id)) throw Error('无效的会话标识');
    return path.join(directory, 'chat-' + id + '.json');
  }
  async function readRaw(id) {
    try {
      return JSON.parse(await readFile(file(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  function enqueue(id, work) {
    const task = (queues.get(id) ?? Promise.resolve()).then(work, work);
    queues.set(id, task);
    const clear = () => {
      if (queues.get(id) === task) queues.delete(id);
    };
    task.then(clear, clear);
    return task;
  }
  function list(id) {
    return enqueue(id, () => readRaw(id));
  }
  function append(id, message) {
    return enqueue(id, async () => {
      await mkdir(directory, { recursive: true });
      const items = await readRaw(id);
      const row = { ...message, id: randomUUID(), time: new Date().toISOString() };
      items.push(row);
      const tmp = file(id) + '.' + randomUUID().slice(0, 8) + '.tmp';
      await writeFile(tmp, JSON.stringify(items), { mode: 0o600 });
      await renameWithRetry(tmp, file(id));
      return row;
    });
  }
  return { list, append };
}
