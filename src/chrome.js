import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loopbackEndpoint, probeCdp } from './doctor.js';
import { TabManager } from './tab-manager.js';
import { createHumanGate, detectHumanGate } from './human-gate.js';
import { createCookieSnapshot, createPcLifecycle, pcChromeFlags, pcCookieParams } from './pc-lifecycle.js';
import { textBudget } from './site-flows.js';
import { createScopedRelay, routeSignal } from './split-routing.js';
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

function targetAdapter(cdp, profileSession, proxy) {
  return {
    async openBackground() {
      const context = profileSession ? {} : await cdp.send('Target.createBrowserContext', {
        disposeOnDetach: true, ...(proxy && { proxyServer: proxy, proxyBypassList: '<-loopback>' })
      });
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

// Runs inside Chrome. Gate text and password values never leave this function.
function readDocument({ origin, limit, selector }, detectGate, detectSignal, isActionPage) {
  if (location.origin !== origin) return { url: location.href, ready: false };
  function visible(element) {
    return element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  }
  const roots = [document];
  for (const root of roots) {
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  const has = (query, predicate = visible) => roots.some(root => [...root.querySelectorAll(query)].some(predicate));
  const text = (document.body?.innerText ?? '').slice(0, 100000);
  const gate = detectGate({
    text,
    captcha: has('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"]'),
    twoFactor: has('input[autocomplete~="one-time-code"]'),
    payment: has('input[autocomplete~="cc-number"], iframe[src*="/3ds/"]')
  });
  const detectedSignal = detectSignal(undefined, text);
  const signal = gate === 'captcha' ? 'bot-check' : gate && detectedSignal === 'location-block' ? null : detectedSignal;
  const sensitive = has('input[type="password"]', input => Boolean(input.value));
  const action = isActionPage(text);
  let value = '';
  let truncated = false;
  if (!gate && !signal && !sensitive && !action) {
    const source = (selector ? document.querySelector(selector)?.innerText ?? '' : text).trim();
    truncated = source.length > limit;
    value = source.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  }
  return { url: location.href, ready: document.readyState === 'complete', gate, signal, sensitive, action, value, truncated };
}

async function render(cdp, { targetId }, task, onHandoff) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  const url = webUrl(task.url);
  const { frameTree } = await send('Page.getFrameTree');
  const frameId = frameTree.frame.id;
  const responses = new Map();
  let blockedRedirect = false;
  let interceptFailure = false;
  const human = createHumanGate();
  const restrictRequests = task.proxy || task.queuedRead;
  const patterns = [restrictRequests ? { urlPattern: '*' } : { resourceType: 'Document' }];
  const unsubscribe = cdp.subscribe(message => {
    if (message.sessionId !== sessionId) return;
    const params = message.params;
    if (message.method === 'Fetch.requestPaused') {
      let block = task.queuedRead && !['GET', 'HEAD'].includes(params.request.method);
      if ((params.frameId === frameId && params.resourceType === 'Document') || task.proxy || task.queuedRead) {
        try {
          block ||= webUrl(params.request.url).origin !== url.origin;
        } catch {
          block = true;
        }
      }
      blockedRedirect ||= block && params.frameId === frameId && params.resourceType === 'Document';
      const method = block ? 'Fetch.failRequest' : 'Fetch.continueRequest';
      const options = { requestId: params.requestId };
      if (block) options.errorReason = 'BlockedByClient';
      void send(method, options).catch(() => { interceptFailure = true; });
    }
    if (message.method === 'Network.responseReceived' && params.type === 'Document' && params.frameId === frameId) {
      responses.set(params.loaderId, params.response.status);
    }
  });
  const expression = `(${readDocument})(${JSON.stringify({
    origin: url.origin, limit: textBudget(task.textLimit), selector: task.selector
  })}, ${detectHumanGate}, ${routeSignal}, ${actionPage})`;
  async function inspect() {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
    return exceptionDetails ? null : result.value;
  }
  try {
    await send('Network.enable');
    if (restrictRequests) await send('Network.setBypassServiceWorker', { bypass: true });
    await send('Fetch.enable', { patterns });
    const navigation = await send('Page.navigate', { url: url.href });
    if (blockedRedirect) return { status: 'action-required', reason: 'cross-origin-redirect' };
    if (navigation.errorText || navigation.isDownload || interceptFailure) {
      return { status: 'unavailable', reason: 'navigation-failed' };
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      let status = responses.get(navigation.loaderId);
      if (status === 429) return { status: 'action-required', reason: 'access-restricted', httpStatus: status, signal: 'rate-limit' };
      if (status >= 400 && !accessBlocked(status)) return { status: 'unavailable', reason: 'http-status', httpStatus: status };
      let page = await inspect();
      if (blockedRedirect) return { status: 'action-required', reason: 'cross-origin-redirect' };
      if (page?.ready && page.url !== 'about:blank' && status !== undefined) {
        if (page.gate && onHandoff && !restrictRequests) {
          const event = human.handoff({ gate: page.gate, url, target: targetId });
          try {
            await send('Fetch.disable');
            await cdp.send('Target.activateTarget', { targetId });
            const controller = new AbortController();
            let timeout;
            const expired = new Promise(resolve => {
              timeout = setTimeout(() => {
                controller.abort();
                resolve(null);
              }, Math.max(1, event.expiresAt - Date.now()));
            });
            let token;
            try {
              token = await Promise.race([expired, onHandoff(event, controller.signal)]);
            } catch {
              token = null;
            } finally {
              clearTimeout(timeout);
              controller.abort();
            }
            await send('Fetch.enable', { patterns });
            if (await human.resume(token, targetId, async () => {
              page = await inspect();
              const current = await send('Page.getFrameTree');
              status = responses.get(current.frameTree.frame.loaderId);
              return { url: page?.url ?? 'about:blank',
                captcha: !page?.ready || blockedRedirect || Boolean(page.gate) || status === undefined || status >= 400 };
            })) {
              if (page.sensitive) return { status: 'action-required', reason: 'password-snapshot-blocked' };
              if (!page.action && !page.signal && page.value) {
                return { status: 'ok', value: page.value, ...(page.truncated && { truncated: true }),
                  ...(event.gate === 'captcha' && { signal: 'bot-check' }) };
              }
              return { status: 'unavailable', reason: 'no-rendered-text' };
            } else {
              return { status: 'action-required', reason: 'human-gate', gate: event.gate,
                ...(event.gate === 'captcha' && { signal: 'bot-check' }) };
            }
          } finally {
            human.cancel(event.token);
          }
        }
        if (page?.gate || page?.signal || page?.action || accessBlocked(status)) {
          return { status: 'action-required', reason: page?.gate ? 'human-gate' : 'access-restricted',
            ...(accessBlocked(status) && { httpStatus: status }),
            ...(page?.gate && { gate: page.gate }), ...(page?.signal && { signal: page.signal }) };
        }
        if (page?.sensitive) return { status: 'action-required', reason: 'password-snapshot-blocked' };
        if (page?.value) return { status: 'ok', value: page.value, ...(page.truncated && { truncated: true }) };
      }
      await delay(50);
    }
    return { status: 'unavailable', reason: 'no-rendered-text' };
  } finally {
    unsubscribe();
  }
}

export function chromeAdapter(endpoint, { profileSession = false, onHandoff } = {}) {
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
      const proxy = task.proxy;
      if (proxy && (useProfile || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(proxy))) {
        cdp.close();
        return { status: 'action-required', reason: 'proxy-not-approved' };
      }
      let scoped;
      try {
        if (proxy) scoped = await createScopedRelay(task.url, Number(new URL(proxy).port));
      } catch {
        cdp.close();
        return { status: 'unavailable', reason: 'relay-offline' };
      }
      const manager = new TabManager({ adapter: targetAdapter(cdp, useProfile, scoped?.url) });
      try {
        const owner = task.agentId ?? 'cli';
        const id = await manager.acquire(owner);
        try {
          return await manager.use(id, owner, target => render(cdp, target, task, onHandoff));
        } finally {
          await manager.release(id, owner);
        }
      } catch {
        return { status: 'unavailable', reason: 'browser-operation-failed' };
      } finally {
        cdp.close();
        await scoped?.close();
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

export async function launchChrome({ executable, port, role, dataDirectory, cookieSync, proxyPacFlag, signal: abort, onReady }) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new RangeError('Invalid browser port');
  if (role !== 'cloud' && role !== 'pc') throw new Error('Invalid browser role');
  const endpoint = 'http://127.0.0.1:' + port;
  abort?.throwIfAborted();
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
  if (role === 'cloud') {
    args.unshift('--headless=new');
    if (proxyPacFlag) args.unshift(proxyPacFlag);
  }
  else args.unshift(...pcChromeFlags);
  const env = { ...process.env };
  delete env.BRIDGE_SYNC_KEY;
  delete env.BRIDGE_PC_SESSION_KEY;
  abort?.throwIfAborted();
  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: true, env });
  const closed = once(child, 'close');
  closed.catch(() => {});
  await once(child, 'spawn');
  const path = join(locks, 'browser-' + randomUUID() + '.lock');
  let cdp;
  let lifecycle;
  let stopping = false;
  const controller = new AbortController();
  const stopChild = () => child.kill();
  const stop = () => {
    if (!lifecycle) return stopChild();
    stopping = true;
    void lifecycle.stop('signal').catch(() => { stopping = false; });
  };
  if (abort) {
    abort.addEventListener('abort', stop, { once: true });
    if (abort.aborted) stop();
  } else {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
  closed.finally(() => controller.abort()).catch(() => {});
  try {
    if (role === 'pc') {
      const deadline = Date.now() + 10_000;
      while (!cdp && !controller.signal.aborted && Date.now() < deadline) {
        const url = await probeCdp(endpoint);
        if (url) cdp = await connectCdp(url);
        else await delay(100);
      }
      if (!cdp && !controller.signal.aborted) throw new Error('PC browser did not start');
      if (!cdp) {
        const [exitCode, signal] = await closed;
        return { exitCode, signal };
      }
      const cookies = cookieSync && createCookieSnapshot({
        path: join(profile, 'bridge-session.sealed'),
        sync: cookieSync,
        readCookies: async () => (await cdp.send('Storage.getCookies')).cookies,
        writeCookies: values => cdp.send('Storage.setCookies', { cookies: values.map(pcCookieParams) })
      });
      if (cookies) await cookies.restore();
      lifecycle = createPcLifecycle({
        snapshot: cookies && (() => cookies.save()),
        close: async () => {
          await cdp.send('Browser.close').catch(stopChild);
        }
      });
      void (async () => {
        while (!controller.signal.aborted) {
          await delay(5_000, undefined, { signal: controller.signal });
          if (stopping) continue;
          try {
            const { targetInfos } = await cdp.send('Target.getTargets');
            const tabs = targetInfos.filter(target => target.type === 'page' && target.url !== 'about:blank')
              .map(target => ({ id: target.targetId, url: target.url }));
            await lifecycle.observe({ tabs, active: tabs.length > 0 });
          } catch {
            // A transient CDP or snapshot failure can be retried on the next sample.
          }
        }
      })().catch(error => {
        if (error.name !== 'AbortError') stop();
      });
    }
    await writeFile(path, JSON.stringify({ format: 'bridge-browser-lock-v1', pid: child.pid }), { flag: 'wx', mode: 0o600 });
    onReady?.();
    const [exitCode, signal] = await closed;
    return { exitCode, signal };
  } finally {
    controller.abort();
    cdp?.close();
    abort?.removeEventListener('abort', stop);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (child.exitCode === null && child.signalCode === null) {
      stopChild();
      await closed.catch(() => {});
    }
    await unlink(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
