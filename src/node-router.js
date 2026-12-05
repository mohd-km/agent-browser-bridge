import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { webUrl } from './waterfall.js';

const pcReasons = new Set(['local-sign-in', 'approved-local-network']);

export function approvedOrigin(value) {
  const url = webUrl(value);
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('Expected an exact PC origin');
  return url.origin;
}

function queueTask(task) {
  const url = webUrl(task.url);
  // A ticket can be retried only as a read, and URL parameters can carry secrets.
  if (!pcReasons.has(task.pcRequirement) || task.requirement === 'interaction' || url.search || url.hash) return null;
  return { url: url.href, requirement: 'render', pcRequirement: task.pcRequirement };
}

export class FileQueue {
  constructor(directory) {
    this.directory = directory;
  }

  #path(id) {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid ticket ID');
    return join(this.directory, id + '.json');
  }

  async enqueue(task) {
    const record = queueTask(task);
    if (!record) throw new Error('Task is not eligible for the read-only queue');
    const id = createHash('sha256').update(JSON.stringify(record)).digest('hex');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = this.#path(id);
    const temporary = join(this.directory, randomUUID() + '.tmp');
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
      await link(temporary, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await rm(temporary, { force: true });
    }
    return id;
  }

  async read(id) {
    const record = queueTask(JSON.parse(await readFile(this.#path(id), 'utf8')));
    if (!record || createHash('sha256').update(JSON.stringify(record)).digest('hex') !== id) {
      throw new Error('Invalid ticket contents');
    }
    return record;
  }

  async complete(id) {
    await rm(this.#path(id), { force: true });
  }

  async list() {
    const names = await readdir(this.directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names.filter(name => /^[0-9a-f]{64}\.json$/.test(name)).map(name => name.slice(0, -5)).sort();
  }
}

export function createNodeRouter({ cloud, pc, queue, pcOrigins = [], local = 'cloud' } = {}) {
  if (local !== 'cloud' && local !== 'pc') throw new Error('Invalid local browser role');
  const approved = new Set(pcOrigins.map(approvedOrigin));
  async function run(adapter, node, task) {
    if (!adapter || !(await adapter.ready())) return { status: 'unavailable', reason: 'node-offline', node };
    const result = await adapter.run(task, { headless: node === 'cloud' });
    return { ...result, node };
  }

  async function onPc(task, reason) {
    if (!pcReasons.has(reason) || !approved.has(webUrl(task.url).origin)) {
      return { status: 'action-required', reason: 'pc-route-not-approved' };
    }
    const result = await run(pc, 'pc', { ...task, pcRequirement: reason });
    if (result.reason !== 'node-offline') return result;
    const pending = queueTask({ ...task, pcRequirement: reason });
    if (!queue || !pending) return result;
    const ticket = await queue.enqueue(pending);
    return { status: 'queued', reason: 'pc-offline', node: 'pc', ticket };
  }

  async function route(task) {
    webUrl(task.url);
    if (task.pcRequirement) return onPc(task, task.pcRequirement);
    let result;
    if (local === 'pc') {
      result = await run(pc, 'pc', task);
      if (result.reason !== 'node-offline' || task.requirement === 'interaction') return result;
    }
    result = await run(cloud, 'cloud', task);
    if (result.status === 'pc-required' && task.requirement !== 'interaction') {
      return onPc(task, result.reason);
    }
    return result;
  }

  return {
    route,
    async retry(id) {
      if (!queue) throw new Error('No PC queue configured');
      const task = await queue.read(id);
      const result = await route(task);
      if (result.status === 'ok') await queue.complete(id);
      return result;
    }
  };
}
