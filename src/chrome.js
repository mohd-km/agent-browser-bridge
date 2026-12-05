import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loopbackEndpoint, probeCdp } from './doctor.js';
import { TabManager } from './tab-manager.js';
import { accessBlocked, actionPage, webUrl } from './waterfall.js';

const commandTimeout = 8000;

async function connectCdp(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const subscribers = new Set();
  let sequence = 0;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('CDP connection timed out')), 2000);
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('CDP connection failed')), { once: true });
      socket.addEventListener('close', () => reject(new Error('CDP disconnected')), { once: true });
    });
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id !== undefined) {
      pending.get(message.id)?.(message.error ? new Error('CDP command failed: ' + message.error.code) : null, message.result);
    } else {
      for (const listener of subscribers) listener(message);
    }
  });
  socket.addEventListener('close', () => {
    for (const settle of pending.values()) settle(new Error('CDP disconnected'));
  });
  return {
    send(method, params = {}, sessionId) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const finish = (error, result) => {
          clearTimeout(timeout);
          pending.delete(id);
          if (error) reject(error);
          else resolve(result);
        };
        const timeout = setTimeout(() => finish(new Error('CDP command timed out')), commandTimeout);
        pending.set(id, finish);
        try {
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        } catch {
          finish(new Error('CDP command could not be sent'));
        }
      });
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    close() {
      socket.close();
    }
  };
}

function targetAdapter(cdp, profileSession) {
  return {
    async openBackground() {
      const context = profileSession ? {} : await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
      try {
        const target = await cdp.send('Target.createTarget', {
          url: 'about:blank', background: true, browserContextId: context.browserContextId
        });
        return { ...target, ...context };
      } catch (error) {
        if (context.browserContextId) {
          await cdp.send('Target.disposeBrowserContext', context).catch(() => {});
        }
        throw error;
      }
    },
    async close({ targetId, browserContextId }) {
      if (browserContextId) await cdp.send('Target.disposeBrowserContext', { browserContextId });
      else await cdp.send('Target.closeTarget', { targetId });
    }
  };
}

async function render(cdp, { targetId }, task) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  const url = webUrl(task.url);
  const { frameTree } = await send('Page.getFrameTree');
  const frameId = frameTree.frame.id;
  const responses = new Map();
  let blockedRedirect = false;
  let interceptFailure = false;
  const unsubscribe = cdp.subscribe(message => {
    if (message.sessionId !== sessionId) return;
    const params = message.params;
    if (message.method === 'Fetch.requestPaused') {
      let block = false;
      if (params.frameId === frameId) {
        try {
          block = webUrl(params.request.url).origin !== url.origin;
        } catch {
          block = true;
        }
      }
      blockedRedirect ||= block;
      const method = block ? 'Fetch.failRequest' : 'Fetch.continueRequest';
      const options = { requestId: params.requestId };
      if (block) options.errorReason = 'BlockedByClient';
      void send(method, options).catch(() => { interceptFailure = true; });
    }
    if (message.method === 'Network.responseReceived' && params.type === 'Document' && params.frameId === frameId) {
      responses.set(params.loaderId, params.response.status);
    }
  });
  try {
    await send('Network.enable');
    await send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
    const navigation = await send('Page.navigate', { url: url.href });
    if (blockedRedirect) return { status: 'action-required', reason: 'cross-origin-redirect' };
    if (navigation.errorText || navigation.isDownload || interceptFailure) {
      return { status: 'unavailable', reason: 'navigation-failed' };
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const status = responses.get(navigation.loaderId);
      if (accessBlocked(status)) return { status: 'action-required', reason: 'access-restricted', httpStatus: status };
      if (status >= 400) return { status: 'unavailable', reason: 'http-status', httpStatus: status };
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: '({url: location.href, ready: document.readyState === "complete", text: (document.body?.innerText ?? "").slice(0, 100000)})',
        returnByValue: true
      });
      if (blockedRedirect) return { status: 'action-required', reason: 'cross-origin-redirect' };
      if (!exceptionDetails && result.value?.ready && result.value.url !== 'about:blank' && status !== undefined) {
        const text = result.value.text.trim();
        if (actionPage(text)) return { status: 'action-required', reason: 'page-requires-human' };
        if (text) return { status: 'ok', value: text };
      }
      await delay(50);
    }
    return { status: 'unavailable', reason: 'no-rendered-text' };
  } finally {
    unsubscribe();
  }
}

export function chromeAdapter(endpoint, { profileSession = false } = {}) {
  const origin = loopbackEndpoint(endpoint);
  return {
    async ready() {
      return Boolean(await probeCdp(origin));
    },
    async run(task) {
      if (task.requirement === 'interaction') return { status: 'action-required', reason: 'interaction-adapter-required' };
      const url = await probeCdp(origin);
      if (!url) return { status: 'unavailable', reason: 'node-offline' };
      let cdp;
      try {
        cdp = await connectCdp(url);
      } catch {
        return { status: 'unavailable', reason: 'node-offline' };
      }
      const useProfile = profileSession && task.pcRequirement === 'local-sign-in';
      const manager = new TabManager({ adapter: targetAdapter(cdp, useProfile) });
      try {
        const owner = task.agentId ?? 'cli';
        const id = await manager.acquire(owner);
        try {
          return await manager.use(id, owner, target => render(cdp, target, task));
        } finally {
          await manager.release(id, owner);
        }
      } catch {
        return { status: 'unavailable', reason: 'browser-operation-failed' };
      } finally {
        cdp.close();
      }
    },
    async inspect() {
      const url = await probeCdp(origin);
      if (!url) return { status: 'unavailable', reason: 'node-offline' };
      const cdp = await connectCdp(url);
      try {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const { browserContextIds } = await cdp.send('Target.getBrowserContexts');
        return { status: 'ok', pageCount: targetInfos.filter(target => target.type === 'page').length,
          isolatedContextCount: browserContextIds.length };
      } finally {
        cdp.close();
      }
    }
  };
}

export async function launchChrome({ executable, port, role, dataDirectory }) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new RangeError('Invalid browser port');
  if (role !== 'cloud' && role !== 'pc') throw new Error('Invalid browser role');
  const endpoint = 'http://127.0.0.1:' + port;
  if (await probeCdp(endpoint)) throw new Error('A browser is already listening on this port');
  const locks = resolve(dataDirectory, 'locks');
  const profile = resolve(dataDirectory, 'chrome-' + role + '-' + port);
  await mkdir(locks, { recursive: true, mode: 0o700 });
  await mkdir(profile, { recursive: true, mode: 0o700 });
  const args = [
    '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + port, '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-background-networking', 'about:blank'
  ];
  if (role === 'cloud') args.unshift('--headless=new');
  const env = { ...process.env };
  delete env.BRIDGE_SYNC_KEY;
  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true, env });
  const closed = once(child, 'close');
  closed.catch(() => {});
  await once(child, 'spawn');
  const path = join(locks, 'browser-' + randomUUID() + '.lock');
  const stop = () => child.kill();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await writeFile(path, JSON.stringify({ format: 'bridge-browser-lock-v1', pid: child.pid }), { flag: 'wx', mode: 0o600 });
    const [exitCode, signal] = await closed;
    return { exitCode, signal };
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (child.exitCode === null && child.signalCode === null) {
      stop();
      await closed.catch(() => {});
    }
    await unlink(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
