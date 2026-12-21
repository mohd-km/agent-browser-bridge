import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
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

  async run(id, work, { pulling = false, supervised = false } = {}) {
    const path = this.#path(id);
    const claim = path + '.claim';
    const parked = path + '.parked';
    try {
      await mkdir(claim, { mode: 0o700 });
    } catch (error) {
      if (error.code === 'EEXIST') return { status: 'unavailable', reason: 'ticket-claimed' };
      if (error.code === 'ENOENT') return { status: 'unavailable', reason: 'ticket-missing' };
      throw error;
    }
    try {
      const checkpoint = await this.checkpoint(id);
      if (checkpoint && pulling) return { status: 'unavailable', reason: 'ticket-parked' };
      if (checkpoint?.gate && !supervised) {
        return { status: 'action-required', reason: 'human-gate', gate: checkpoint.gate, ticket: id };
      }
      let task;
      try {
        task = await this.read(id);
      } catch (error) {
        if (error.code === 'ENOENT') return { status: 'unavailable', reason: 'ticket-missing' };
        if (!pulling) throw error;
      }
      const result = task ? await work({ ...task, queuedRead: true }) : { status: 'action-required', reason: 'invalid-ticket' };
      if (result.status === 'ok') {
        await rm(parked, { force: true });
        await this.complete(id);
      } else if (['captcha', 'payment', 'two-factor'].includes(result.gate) ||
          (pulling && !['node-offline', 'routing-state-busy'].includes(result.reason))) {
        const saved = { reason: result.reason, ...(result.reason === 'human-gate' && { gate: result.gate }) };
        const temporary = parked + '.' + randomUUID();
        try {
          await writeFile(temporary, JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
          await rename(temporary, parked);
        } finally { await rm(temporary, { force: true }); }
      }
      return result.reason === 'human-gate' ? { ...result, ticket: id } : result;
    } finally {
      await rmdir(claim);
    }
  }

  async checkpoint(id) {
    try {
      const raw = await readFile(this.#path(id) + '.parked', 'utf8');
      return raw ? JSON.parse(raw) : { reason: 'parked' };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async list() {
    const names = await readdir(this.directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names.filter(name => /^[0-9a-f]{64}\.json$/.test(name)).map(name => name.slice(0, -5)).sort();
  }
}

export function createNodeRouter({ cloud, pc, supervisedPc, queue, pcOrigins = [], local = 'cloud', pullOnly = false, affinity } = {}) {
  if (local !== 'cloud' && local !== 'pc') throw new Error('Invalid local browser role');
  const approved = new Set(pcOrigins.map(approvedOrigin));
  async function run(adapter, node, task, supervised = false) {
    if (!adapter || !(await adapter.ready())) return { status: 'unavailable', reason: 'node-offline', node };
    const result = await adapter.run(task, { headless: node === 'cloud', supervised });
    return { ...result, node };
  }

  async function onPc(task, reason) {
    if (!pcReasons.has(reason) || !approved.has(webUrl(task.url).origin)) {
      return { status: 'action-required', reason: 'pc-route-not-approved' };
    }
    const result = pullOnly && local === 'cloud'
      ? { status: 'unavailable', reason: 'node-offline', node: 'pc' }
      : await run(pc, 'pc', { ...task, pcRequirement: reason });
    if (reason === 'approved-local-network' && result.status === 'ok') await affinity?.record(task.url, 'pc');
    if (result.reason !== 'node-offline') return result;
    const pending = queueTask({ ...task, pcRequirement: reason });
    if (!queue || !pending) return result;
    const ticket = await queue.enqueue(pending);
    return { status: 'queued', reason: pullOnly && local === 'cloud' ? 'pc-pull' : 'pc-offline', node: 'pc', ticket };
  }

  async function route(task) {
    webUrl(task.url);
    if (task.supervised) {
      if (local !== 'pc' || task.proxy) return { status: 'action-required', reason: 'supervised-pc-required' };
      if (task.pcRequirement && !approved.has(webUrl(task.url).origin)) {
        return { status: 'action-required', reason: 'pc-route-not-approved' };
      }
      return run(supervisedPc, 'pc', task, true);
    }
    if (task.proxy) {
      if (local !== 'cloud' || task.pcRequirement) return { status: 'action-required', reason: 'protected-route-conflict' };
      return run(cloud, 'cloud', task);
    }
    if (task.pcRequirement) return onPc(task, task.pcRequirement);
    const origin = webUrl(task.url).origin;
    if (local === 'cloud' && task.requirement !== 'interaction' && approved.has(origin) &&
        await affinity?.get(task.url) === 'pc') {
      return onPc(task, 'approved-local-network');
    }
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

  async function pullOnce() {
    if (local !== 'pc' || !queue?.run) throw new Error('A PC and shared file queue are required');
    const results = [];
    for (const ticket of await queue.list()) {
      const result = await queue.run(ticket, task => approved.has(webUrl(task.url).origin)
        ? run(pc, 'pc', task)
        : { status: 'action-required', reason: 'pc-route-not-approved' }, { pulling: true });
      if (!['ticket-claimed', 'ticket-parked', 'ticket-missing'].includes(result.reason)) {
        results.push({ ticket, status: result.status, reason: result.reason });
      }
      if (result.reason === 'node-offline') break;
    }
    return results;
  }

  return {
    route,
    pullOnce,
    async poll({ intervalMs = 5_000, signal, report = () => {} } = {}) {
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new Error('Invalid polling interval');
      while (!signal?.aborted) {
        for (const result of await pullOnce()) report(result);
        try {
          await delay(intervalMs, undefined, { signal });
        } catch (error) {
          if (error.name !== 'AbortError') throw error;
        }
      }
    },
    async retry(id, { supervised = false } = {}) {
      if (!queue) throw new Error('No PC queue configured');
      if (pullOnly && local === 'cloud') return { status: 'action-required', reason: 'retry-on-pc' };
      if (queue.run) return queue.run(id, task => route({ ...task, supervised }), { supervised });
      const task = await queue.read(id);
      const result = await route(task);
      if (result.status === 'ok') await queue.complete(id);
      return result;
    }
  };
}
