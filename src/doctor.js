import { connect } from 'node:net';
import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export function loopbackEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use an HTTP CDP endpoint on a loopback address');
  }
  return url.origin;
}

export async function probeCdp(endpoint, { timeoutMs = 1000 } = {}) {
  const origin = loopbackEndpoint(endpoint);
  try {
    const response = await fetch(origin + '/json/version', { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const metadata = await response.json();
    const ws = new URL(metadata.webSocketDebuggerUrl);
    const base = new URL(origin);
    if (!metadata.Browser || ws.protocol !== 'ws:' || ws.username || ws.password ||
        !['127.0.0.1', '[::1]'].includes(ws.hostname) ||
        !/^\/devtools\/browser\/[a-zA-Z0-9_-]+$/.test(ws.pathname) || ws.search || ws.hash) return null;
    // The browser may advertise its own port when accessed through a local tunnel.
    return 'ws://' + base.host + ws.pathname;
  } catch {
    return null;
  }
}

export function probePort(port, timeoutMs = 1000) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid Playwright port');
  return new Promise(resolve => {
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = ready => {
      socket.destroy();
      resolve(ready);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });
}

export async function processStatus(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === 'ESRCH' ? 'missing' : 'unknown';
  }
  if (process.platform !== 'linux') return 'running';
  try {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
    return /^ [ZX] /.test(stat.slice(stat.lastIndexOf(')') + 1)) ? 'zombie' : 'running';
  } catch {
    return 'unknown';
  }
}

export async function doctor({ cdp, playwrightPort, lockDirectory, repair = false,
  inspectProcess = processStatus, restartCdp } = {}) {
  const checks = [];
  const actions = [];
  if (cdp) {
    let ready = Boolean(await probeCdp(cdp));
    if (!ready) {
      let status = 'recommended';
      if (repair && restartCdp) {
        try {
          await restartCdp();
          ready = Boolean(await probeCdp(cdp));
          status = ready ? 'applied' : 'failed';
        } catch {
          status = 'failed';
        }
      }
      actions.push({ action: 'restart-managed-cdp', status });
    }
    checks.push({ check: 'cdp', status: ready ? 'ready' : 'unreachable' });
  }
  if (playwrightPort !== undefined) {
    const ready = await probePort(playwrightPort);
    checks.push({ check: 'playwright-tcp', status: ready ? 'ready' : 'unreachable' });
    if (!ready) actions.push({ action: 'check-playwright-service', status: 'recommended' });
  }
  if (lockDirectory) {
    const entries = await readdir(lockDirectory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of entries.sort().filter(name => /^browser-[a-f0-9-]{36}\.lock$/.test(name))) {
      const path = join(lockDirectory, name);
      try {
        const before = await lstat(path);
        if (!before.isFile() || before.size > 4096) continue;
        const lock = JSON.parse(await readFile(path, 'utf8'));
        if (lock.format !== 'bridge-browser-lock-v1' || !Number.isSafeInteger(lock.pid) || lock.pid < 2) {
          checks.push({ check: 'lock', name, status: 'invalid' });
          continue;
        }
        let status = await inspectProcess(lock.pid);
        if (status === 'zombie') actions.push({ action: 'reap-managed-browser-via-parent', name, status: 'recommended' });
        if (status === 'missing' || status === 'zombie') {
          const action = { action: 'remove-stale-lock', name, status: 'recommended' };
          if (repair) {
            const after = await lstat(path);
            if (before.ino === after.ino && before.dev === after.dev && before.mtimeMs === after.mtimeMs) {
              await unlink(path);
              action.status = 'applied';
              if (status === 'missing') status = 'removed';
            } else {
              action.status = 'skipped';
            }
          }
          actions.push(action);
        }
        checks.push({ check: 'lock', name, status });
      } catch {
        checks.push({ check: 'lock', name, status: 'unreadable' });
      }
    }
  }
  const ok = checks.every(check => ['ready', 'running', 'removed'].includes(check.status));
  return { ok, checks, actions };
}
