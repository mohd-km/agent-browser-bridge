import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request as requestHttp } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { domainToASCII } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import { webUrl } from './web-policy.js';

export const relayProbeMs = 600;
const sitePauseMs = 3 * 60 * 60_000;
const accountPauseMs = 12 * 60 * 60_000;

function relayPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid relay port');
  return port;
}

function hostname(value) {
  const ascii = domainToASCII(value.toLowerCase());
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(ascii) ||
      /[^\p{Letter}\p{Number}.-]/u.test(value)) throw new Error('Invalid routing hostname');
  return ascii;
}

export function probeRelay(port) {
  relayPort(port);
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(finish, relayProbeMs, false);
    function finish(ready) {
      clearTimeout(timer);
      socket.destroy();
      resolve(ready);
    }
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function createPac(domains, port) {
  const hosts = [...new Set(domains.map(hostname))].sort();
  return `function FindProxyForURL(url, host) {
  var hosts = ${JSON.stringify(hosts)};
  host = host.toLowerCase().replace(/\\.$/, "");
  for (var i = 0; i < hosts.length; i++) {
    if (host === hosts[i]) return "PROXY 127.0.0.1:${relayPort(port)}";
  }
  return "DIRECT";
}
`;
}

export function protectedPacFlag(domains, port) {
  if (!domains.length) return null;
  const script = createPac(domains, port);
  return '--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(script).toString('base64');
}

export function routeSignal(status, text = '') {
  if (status === 429) return 'rate-limit';
  if (/\b(?:too many requests|rate limit exceeded)\b/i.test(text)) return 'rate-limit';
  if (/\b(?:verify (?:that )?you are human|checking your browser|captcha challenge|automated traffic)\b/i.test(text)) return 'bot-check';
  if (/\b(?:security checkpoint|account (?:is )?(?:temporarily )?(?:locked|suspended|restricted))\b/i.test(text)) return 'account-checkpoint';
  if (/\b(?:not (?:available|accessible) (?:in|from) your (?:country|region|location)|geo(?:graphic)?[ -]restricted)\b/i.test(text)) return 'location-block';
  return null;
}

export function createSplitRouting({ domains = [], protectedDomains = [], port, now = Date.now, probe = probeRelay, state = new Map() } = {}) {
  const allowed = new Set(domains.map(hostname));
  const protectedHosts = new Set(protectedDomains.map(hostname));
  if (allowed.size || protectedHosts.size || port !== undefined) relayPort(port);

  async function run(task, read) {
    const host = webUrl(task.url).hostname.replace(/\.$/, '');
    const site = state.get(host) ?? {};
    const accounts = site.accounts ?? new Map();
    const accountId = task.accountId ?? null;
    const account = accounts.get(accountId);
    if (account?.until > now() || site.until > now()) return { status: 'action-required', reason: 'cooldown' };

    function observe(result) {
      if (['rate-limit', 'bot-check'].includes(result.signal)) site.until = now() + sitePauseMs;
      if (result.signal === 'account-checkpoint') {
        const strikes = Math.min((accounts.get(accountId)?.strikes ?? 0) + 1, 16);
        accounts.set(accountId, { strikes, until: now() + accountPauseMs * 2 ** (strikes - 1) });
        site.accounts = accounts;
      }
      state.set(host, site);
      return result;
    }

    // Claim a first contact synchronously so concurrent callers cannot all switch routes.
    const first = !site.seen;
    site.seen = true;
    state.set(host, site);
    const protectedRoute = protectedHosts.has(host);
    const relay = (protectedRoute || allowed.has(host)) && 'http://127.0.0.1:' + port;
    if (protectedRoute || (site.relay && relay)) {
      if (!(await probe(port))) return { status: 'unavailable', reason: 'relay-offline' };
      return observe(await read({ ...task, proxy: relay }));
    }
    const result = observe(await read(task));
    if (first && result.signal === 'location-block' && relay && await probe(port) && !(site.until > now())) {
      site.relay = true;
      return observe(await read({ ...task, proxy: relay }));
    }
    return result;
  }

  return { run };
}

export async function withRoutingState(directory, url, work) {
  const host = webUrl(url).hostname.replace(/\.$/, '');
  const key = createHash('sha256').update(host).digest('hex');
  const path = join(directory, key);
  const lock = path + '.lock';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return { status: 'unavailable', reason: 'routing-state-busy' };
    throw error;
  }
  const temporary = join(lock, 'state');
  try {
    const state = await readFile(path).then(deserialize, error => {
      if (error.code !== 'ENOENT') throw error;
      return new Map();
    });
    try {
      return await work(state);
    } finally {
      await writeFile(temporary, serialize(state), { mode: 0o600 });
      await rename(temporary, path);
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

// A browser context also makes background and subresource requests. Enforce the
// selected origin at the proxy boundary even for requests CDP never sees.
export async function createScopedRelay(target, port) {
  const origin = webUrl(target);
  relayPort(port);
  const sockets = new Set();
  const server = createServer((request, response) => {
    let url;
    try {
      url = webUrl(request.url);
    } catch {
      response.writeHead(403).end();
      return;
    }
    if (origin.protocol !== 'http:' || url.origin !== origin.origin || !['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(403).end();
      return;
    }
    const headers = { ...request.headers, host: origin.host, connection: 'close' };
    for (const header of (request.headers.connection ?? '').split(',')) delete headers[header.trim().toLowerCase()];
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = requestHttp({
      hostname: '127.0.0.1', port, path: url.href, method: request.method, headers, agent: false, timeout: 8000
    }, result => {
      response.writeHead(result.statusCode, result.headers);
      result.pipe(response);
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.on('close', () => upstream.destroy());
    upstream.end();
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (request, socket, head) => {
    const authority = origin.hostname + ':' + (origin.port || '443');
    if (origin.protocol !== 'https:' || request.url.toLowerCase() !== authority) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = createConnection({ host: '127.0.0.1', port });
    upstream.setTimeout(8000, () => upstream.destroy());
    upstream.once('connect', () => {
      upstream.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
