#!/usr/bin/env node
import { serveMcp } from './mcp-adapter.js';
import { loadEnvFile } from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromeAdapter, launchChrome } from './chrome.js';
import { stageDownloads } from './downloads.js';
import { detectHumanGate } from './human-gate.js';
import { createOtpInbox } from './otp-inbox.js';
import { createSiteFlows, textBudget } from './site-flows.js';
import { createPac, createSplitRouting, protectedPacFlag, probeRelay, withRoutingState } from './split-routing.js';
import { createVaultFill } from './vault-fill.js';
import { doctor, loopbackEndpoint } from './doctor.js';
import { createNodeRouter, FileQueue } from './node-router.js';
import { createPortalGuard, loadBlocklist, withPortalGuardState } from './portal-guard.js';
import { createDomainAffinity } from './domain-affinity.js';
import { createSessionSync } from './session-sync.js';
import { httpReader, waterfall, webUrl } from './waterfall.js';

const help = `agent-browser-bridge

  route URL [--render] [--api URL] [--pc local-sign-in|approved-local-network]
    [--snapshot-mode none] [--text-limit NUMBER] [--human-handoff]
  route --pending
  route --retry TICKET [--supervised]
  mcp
  guard check URL
  pull [--once] [--chrome PATH]
  pac OUTPUT_FILE
  downloads STAGING DESTINATION COMPLETED_JSON [--watch]
  flow save URL [--selector CSS]
  flow run ORIGIN [--text-limit NUMBER]
  auth vault ORIGIN REFERENCE --adapter PATH
  auth inbox ORIGIN --adapter PATH
  sync seal RECORDS_JSON ENVELOPE
  sync merge OUTPUT_ENVELOPE ENVELOPE [ENVELOPE ...]
  sync open ENVELOPE OUTPUT_JSON
  sync plan CURRENT_JSON ENVELOPE OUTPUT_JSON
  tabs
  doctor [--repair]
  browser --chrome PATH [--port NUMBER]`;

const affinity = createDomainAffinity('data/affinity');
const print = data => console.log(JSON.stringify(data, null, 2));
const list = value => value ? value.split(',').map(item => item.trim()).filter(Boolean) : [];
const read = path => readFile(path, 'utf8');
const writeNew = (path, data) => writeFile(path, data + '\n', { flag: 'wx', mode: 0o600 });

function config() {
  try {
    loadEnvFile();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const role = process.env.BRIDGE_NODE || 'cloud';
  if (!['cloud', 'pc'].includes(role)) throw new Error('Invalid role');
  return {
    role,
    cloud: process.env.BRIDGE_CLOUD_CDP ?? (role === 'cloud' ? 'http://127.0.0.1:9222' : ''),
    pc: process.env.BRIDGE_PC_CDP || (role === 'pc' ? 'http://127.0.0.1:9222' : ''),
    queueDirectory: process.env.BRIDGE_QUEUE_DIRECTORY,
    relayDomains: list(process.env.BRIDGE_RELAY_DOMAINS),
    protectedDomains: list(process.env.BRIDGE_PROTECTED_DOMAINS),
    relayPort: process.env.BRIDGE_RELAY_PORT ? Number(process.env.BRIDGE_RELAY_PORT) : undefined,
    profileSession: process.env.BRIDGE_PC_PROFILE_SESSION === 'true',
    pcOrigins: list(process.env.BRIDGE_PC_ORIGINS),
    playwrightPort: process.env.BRIDGE_PLAYWRIGHT_PORT ? Number(process.env.BRIDGE_PLAYWRIGHT_PORT) : undefined,
    portalGuardFile: process.env.BRIDGE_PORTAL_GUARD_FILE || 'data/portal-guard.json'
  };
}

async function syncCommand(args) {
  const sync = createSessionSync({ key: process.env.BRIDGE_SYNC_KEY, domains: list(process.env.BRIDGE_SYNC_DOMAINS),
    storageOrigins: list(process.env.BRIDGE_SYNC_STORAGE_ORIGINS), log: print });
  const [action, source, destination, ...more] = args;
  if (!source || !destination) throw new Error('Expected input and output paths');
  if (action === 'plan' && more.length === 1) {
    const local = JSON.parse(await read(source));
    const peers = sync.open(await read(destination));
    await writeNew(more[0], JSON.stringify(sync.ops(local, peers), null, 2));
  } else if (action === 'merge') {
    const envelopes = await Promise.all([destination, ...more].map(read));
    await writeNew(source, sync.seal(sync.merge(...envelopes.map(envelope => sync.open(envelope)))));
  } else if (more.length === 0 && action === 'seal') {
    await writeNew(destination, sync.seal(JSON.parse(await read(source))));
  } else if (more.length === 0 && action === 'open') {
    const records = sync.open(await read(source));
    await writeNew(destination, JSON.stringify(records, null, 2));
  } else {
    throw new Error('Invalid sync command');
  }
}

function connectorFor(value, target) {
  if (!value) return undefined;
  const api = webUrl(value);
  if (api.origin !== webUrl(target).origin) throw new Error('The API must use the same origin');
  const reader = httpReader();
  return async () => {
    const result = await reader({ url: api.href });
    if (result.status !== 'ok') return result;
    try {
      return { status: 'ok', value: JSON.parse(result.value) };
    } catch {
      return { status: 'unavailable', reason: 'invalid-api-json' };
    }
  };
}

async function localHandoff(event, signal) {
  console.error(JSON.stringify(event));
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    await terminal.question('Clear the gate in the displayed browser, then press Enter. ', { signal });
    return event.token;
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
    return null;
  } finally {
    terminal.close();
  }
}

function routerFor(settings, { onHandoff, protectPc = false, startPc } = {}) {
  const localPc = settings.role === 'pc' || !settings.queueDirectory;
  if (settings.role === 'pc' && new URL(loopbackEndpoint(settings.pc)).hostname !== '127.0.0.1') {
    throw new Error('PC DevTools must bind to 127.0.0.1');
  }
  const pc = localPc && settings.pc
    ? chromeAdapter(settings.pc, { profileSession: settings.profileSession }) : null;
  if (pc && startPc) {
    const ready = pc.ready;
    pc.ready = async () => await ready() || await startPc();
  }
  const queue = new FileQueue(settings.queueDirectory || 'data/queue');
  const supervisedEndpoint = onHandoff && process.env.SUPERVISED_CDP
    ? loopbackEndpoint(process.env.SUPERVISED_CDP) : null;
  if (supervisedEndpoint && settings.pc && supervisedEndpoint === loopbackEndpoint(settings.pc)) {
    throw new Error('The supervised endpoint must be separate from the background PC endpoint');
  }
  const router = createNodeRouter({
    local: settings.role, affinity, pcOrigins: settings.pcOrigins, queue, pullOnly: Boolean(settings.queueDirectory),
    cloud: settings.cloud ? chromeAdapter(settings.cloud) : null,
    supervisedPc: supervisedEndpoint
      ? chromeAdapter(supervisedEndpoint, { onHandoff, profileSession: true }) : null,
    pc: pc && protectPc ? { ready: pc.ready, run: task => routedRead(settings, task, pc.run) } : pc
  });
  return { router, queue };
}

function routedRead(settings, task, readTask) {
  const domains = settings.role === 'cloud' && !task.pcRequirement ? settings.relayDomains : [];
  return withRoutingState('data/routing', task.url, state =>
    createSplitRouting({ domains, protectedDomains: settings.role === 'cloud' ? settings.protectedDomains : [],
      port: settings.relayPort, state }).run(task, readTask));
}

async function routeCommand(args, settings) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    render: { type: 'boolean' }, api: { type: 'string' }, pc: { type: 'string' },
    pending: { type: 'boolean' }, retry: { type: 'string' },
    'snapshot-mode': { type: 'string' }, 'text-limit': { type: 'string' }, 'human-handoff': { type: 'boolean' }, supervised: { type: 'boolean' }
  } });
  const [url] = positionals;
  const supervised = values.supervised || values['human-handoff'];
  if (positionals.length > 1 || (values.pending && (url || Object.keys(values).length !== 1)) ||
      (values.retry && (url || Object.keys(values).some(key => !['retry', 'supervised', 'human-handoff'].includes(key)))) ||
      (values['snapshot-mode'] !== undefined && values['snapshot-mode'] !== 'none')) throw new Error('Invalid route arguments');
  if (supervised && values.api) throw new Error('Select either supervised Chrome or an API');
  if (supervised && (settings.role !== 'pc' || !process.env.SUPERVISED_CDP || !process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error('Human handoff needs a PC terminal');
  }
  const { router, queue } = routerFor(settings, {
    onHandoff: supervised && localHandoff, protectPc: Boolean(values.retry)
  });
  if (values.pending) return { status: 'ok', tickets: await queue.list() };
  if (values.retry) return router.retry(values.retry, { supervised });
  const target = webUrl(url).href;
  const task = { url: target, requirement: values.render || supervised ? 'render' : 'read', supervised,
    pcRequirement: values.pc, textLimit: textBudget(values['text-limit']) };
  const blockedDomains = await loadBlocklist(settings.portalGuardFile);
  return withPortalGuardState('data/routing', async guardState => {
    const portalGuard = createPortalGuard({ blockedDomains, state: guardState });
    return routedRead(settings, task, async request => {
      const learnedPc = !request.proxy && !request.pcRequirement && settings.role === 'cloud' &&
        settings.pcOrigins.includes(webUrl(request.url).origin) && await affinity.get(request.url) === 'pc';
      return waterfall(learnedPc ? { ...request, pcRequirement: 'approved-local-network' } : request, {
        portalGuard,
        browser: router.route, connector: connectorFor(values.api, url),
        ...(supervised && { http: async () => ({ status: 'needs-browser' }) })
      });
    });
  });
}

async function guardCommand([action, ...args], settings) {
  if (action !== 'check' || args.length !== 1) throw new Error('Invalid guard arguments');
  const blockedDomains = await loadBlocklist(settings.portalGuardFile);
  const result = await withPortalGuardState('data/routing', async guardState => {
    const portalGuard = createPortalGuard({ blockedDomains, state: guardState });
    return portalGuard.check(args[0]);
  });
  print(result);
  if (!result.allowed) process.exitCode = 1;
}

function pcCookieSync() {
  const key = process.env.BRIDGE_PC_SESSION_KEY;
  if (key) return createSessionSync({ key, domains: list(process.env.BRIDGE_SYNC_DOMAINS) });
}

async function pullCommand(args, settings) {
  const { values } = parseArgs({ args, options: { once: { type: 'boolean' }, chrome: { type: 'string' } } });
  if (settings.role !== 'pc' || !settings.queueDirectory) throw new Error('Pull needs a PC and a shared queue directory');
  const controller = new AbortController();
  const stop = () => controller.abort();
  let child;
  async function startPc() {
    if (controller.signal.aborted) return false;
    return new Promise(resolveReady => {
      let signaledReady = false;
      const startupFailed = message => {
        if (controller.signal.aborted) return;
        console.error(message);
        controller.abort();
        process.exitCode = 1;
      };
      child = launchChrome({
        executable: values.chrome, port: Number(new URL(settings.pc).port), role: 'pc',
        dataDirectory: 'data', cookieSync: pcCookieSync(), signal: controller.signal,
        onReady: () => {
          signaledReady = true;
          resolveReady(true);
        }
      }).then(() => {
        if (!signaledReady) startupFailed('The managed PC browser exited before it was ready.');
        resolveReady(false);
      }, error => {
        startupFailed(error.code === 'ENOENT' ? 'Cannot open the configured PC browser.' : 'The managed PC browser could not start.');
        resolveReady(false);
      });
    });
  }
  const { router } = routerFor(settings, { protectPc: true, startPc: values.chrome ? startPc : undefined });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    if (values.once) print(await router.pullOnce());
    else await router.poll({ signal: controller.signal, report: print });
  } finally {
    controller.abort();
    await child;
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function downloadsCommand(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { watch: { type: 'boolean' } } });
  if (positionals.length !== 3) throw new Error('Expected staging, destination and a download manifest');
  const [staging, destination, manifest] = positionals;
  const sweep = async () => stageDownloads({ staging, destination, downloads: JSON.parse(await read(manifest)) });
  if (!values.watch) return print(await sweep());
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!controller.signal.aborted) {
      const files = await sweep();
      if (files.length) print(files);
      await delay(5_000, undefined, { signal: controller.signal });
    }
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

async function flowCommand([action, ...args], settings) {
  if (!['save', 'run'].includes(action)) throw new Error('Invalid flow command');
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: action === 'save'
    ? { selector: { type: 'string' } }
    : { 'text-limit': { type: 'string' } } });
  if (positionals.length !== 1) throw new Error('Expected a URL');
  const [url] = positionals;
  const directory = 'data/flows';
  const recordPath = origin => join(directory, createHash('sha256').update(origin).digest('hex') + '.json');
  const flows = createSiteFlows({ store: {
    async get(origin) {
      return read(recordPath(origin)).then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
    },
    async set(origin, flow) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, randomUUID() + '.tmp');
      try {
        await writeNew(temporary, JSON.stringify(flow));
        await rename(temporary, recordPath(origin));
      } finally {
        await rm(temporary, { force: true });
      }
    }
  } });
  const { router } = routerFor(settings);
  const verify = flow => routedRead(settings, { ...flow, requirement: 'render', textLimit: textBudget(values['text-limit']) }, router.route);
  if (action === 'save') {
    const saved = await flows.remember({ url, selector: values.selector }, verify);
    print({ status: saved ? 'ok' : 'action-required' });
    if (!saved) process.exitCode = 1;
  } else {
    const flow = await flows.get(url);
    const result = flow ? await verify(flow) : { status: 'unavailable', reason: 'missing-flow' };
    print(result);
    if (result.status !== 'ok') process.exitCode = 1;
  }
}

async function authCommand([action, ...args]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { adapter: { type: 'string' } } });
  if (!values.adapter || !['vault', 'inbox'].includes(action) || positionals.length !== (action === 'vault' ? 2 : 1)) {
    throw new Error('Invalid auth arguments');
  }
  const [origin, reference] = positionals;
  const target = webUrl(origin);
  if (target.origin !== origin || target.protocol !== 'https:') throw new Error('Expected an HTTPS origin');
  // Adapter code is installed locally by the browser owner and runs with that owner's privileges.
  const adapter = (await import(pathToFileURL(resolve(values.adapter)).href)).default;
  if (action === 'inbox') {
    const inbox = createOtpInbox({ sendersBySite: await adapter.trustedSenders(origin) });
    let accepted = false;
    for await (const message of adapter.messages(origin)) {
      const { sender, body, receivedAt } = message;
      accepted = inbox.ingest({ sender, body, receivedAt, site: origin }) || accepted;
    }
    // A one-shot CLI invocation reports only whether the inbox accepted a message.
    // Use the Node API for a long-lived inbox or to consume a code on an authorized page.
    print({ status: 'ok', accepted });
    return;
  }
  const page = await adapter.open(origin);
  try {
    if (detectHumanGate(await page.inspectGate())) {
      print({ status: 'action-required', reason: 'human-gate' });
      process.exitCode = 1;
      return;
    }
    await createVaultFill({ resolve: adapter.resolve.bind(adapter) }).fill(page, reference, { origin });
    print({ status: 'ok' });
  } finally {
    await page.release();
  }
}

async function main([command, ...args]) {
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(help);
    return;
  }
  const settings = config();
  const localEndpoint = settings[settings.role];
  if (command === 'sync') return syncCommand(args);
  if (command === 'guard') return guardCommand(args, settings);
  if (command === 'pull') return pullCommand(args, settings);
  if (command === 'auth') return authCommand(args);
  if (command === 'flow') return flowCommand(args, settings);
  if (command === 'pac' && args.length === 1) {
    return writeNew(args[0], createPac([...settings.relayDomains, ...settings.protectedDomains], settings.relayPort));
  }
  if (command === 'downloads') return downloadsCommand(args);
  if (command === 'mcp' && !args.length) {
    return serveMcp({
      origins: (process.env.BROWSER_MCP_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean),
      route: ({ url, render }) => routeCommand([...(render ? ['--render'] : []), '--', url], settings)
    });
  }
  if (command === 'route') {
    const result = await routeCommand(args, settings);
    print(result);
    if (!['ok', 'queued'].includes(result.status)) process.exitCode = 1;
    return;
  }
  if (command === 'tabs' && !args.length) {
    const nodes = [['cloud', settings.cloud], ['pc', settings.pc]].filter(([, endpoint]) => endpoint);
    const results = await Promise.all(nodes.map(async ([node, endpoint]) => ({ node, ...(await chromeAdapter(endpoint).inspect()) })));
    print(results);
    if (!results.length || results.some(result => result.status !== 'ok')) process.exitCode = 1;
    return;
  }
  if (command === 'doctor') {
    const { values } = parseArgs({ args, options: { repair: { type: 'boolean' } } });
    const endpoints = [['cloud', settings.cloud], ['pc', settings.pc]].filter(([, endpoint]) => endpoint);
    const results = await Promise.all(endpoints.map(async ([node, cdp]) => ({ node, ...(await doctor({ cdp })) })));
    results.push(await doctor({ lockDirectory: 'data/locks', playwrightPort: settings.playwrightPort, repair: values.repair }));
    if (settings.role === 'cloud' && settings.protectedDomains.length) {
      protectedPacFlag(settings.protectedDomains, settings.relayPort);
      const ok = await probeRelay(settings.relayPort);
      results.push({ ok, checks: [{ check: 'protected-relay', status: ok ? 'ready' : 'offline-fail-closed' }] });
    }
    print(results);
    if (results.some(result => !result.ok)) process.exitCode = 1;
    return;
  }
  if (command === 'browser') {
    const { values } = parseArgs({ args, options: { chrome: { type: 'string' }, port: { type: 'string' } } });
    const port = Number(values.port ?? (localEndpoint ? new URL(localEndpoint).port : 9222));
    const cookieSync = settings.role === 'pc' ? pcCookieSync() : undefined;
    const result = await launchChrome({
      executable: values.chrome || 'google-chrome', port, role: settings.role, dataDirectory: 'data', cookieSync,
      proxyPacFlag: settings.role === 'cloud' ? protectedPacFlag(settings.protectedDomains, settings.relayPort) : null
    });
    print(result);
    if (result.exitCode !== 0 && result.signal !== 'SIGTERM' && result.signal !== 'SIGINT') process.exitCode = 1;
    return;
  }
  throw new Error('Unknown command');
}

main(process.argv.slice(2)).catch(error => {
  const hints = {
    EEXIST: 'The output file already exists.',
    ENOENT: 'An input file, ticket, or browser executable could not be opened.',
    EACCES: 'Permission denied opening a local file or browser executable.'
  };
  console.error(hints[error.code] ?? 'Command failed. Check arguments and local configuration with --help and doctor.');
  process.exitCode = 1;
});
