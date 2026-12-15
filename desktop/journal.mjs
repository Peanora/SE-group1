import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function createJournal(directory) {
  const queues = new Map();
  function file(id) {
    if (!/^[\w-]{1,128}$/.test(id)) throw Error('无效的会话标识');
    return path.join(directory, 'chat-' + id + '.json');
  }
  async function list(id) {
    try {
      return JSON.parse(await readFile(file(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  function append(id, message) {
    const write = async () => {
      await mkdir(directory, { recursive: true });
      const items = await list(id);
      const row = { ...message, id: randomUUID(), time: new Date().toISOString() };
      items.push(row);
      const tmp = file(id) + '.tmp';
      await writeFile(tmp, JSON.stringify(items), { mode: 0o600 });
      await rename(tmp, file(id));
      return row;
    };
    const task = (queues.get(id) ?? Promise.resolve()).then(write, write);
    queues.set(id, task);
    const clear = () => {
      if (queues.get(id) === task) queues.delete(id);
    };
    task.then(clear, clear);
    return task;
  }
  return { list, append };
}
