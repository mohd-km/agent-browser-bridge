#!/usr/bin/env node
import { loadEnvFile } from 'node:process';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { chromeAdapter, launchChrome } from './chrome.js';
import { doctor } from './doctor.js';
import { createNodeRouter, FileQueue } from './node-router.js';
import { createSessionSync } from './session-sync.js';
import { httpReader, waterfall, webUrl } from './waterfall.js';

const help = `agent-browser-bridge

  route URL [--render] [--api URL] [--pc local-sign-in|approved-local-network]
  route --pending
  route --retry TICKET
  sync seal RECORDS_JSON ENVELOPE
  sync merge OUTPUT_ENVELOPE ENVELOPE [ENVELOPE ...]
  sync open ENVELOPE OUTPUT_JSON
  tabs
  doctor [--repair]
  browser --chrome PATH [--port NUMBER]`;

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
    pc: process.env.BRIDGE_PC_CDP ?? (role === 'pc' ? 'http://127.0.0.1:9222' : ''),
    profileSession: process.env.BRIDGE_PC_PROFILE_SESSION === 'true',
    pcOrigins: list(process.env.BRIDGE_PC_ORIGINS),
    playwrightPort: process.env.BRIDGE_PLAYWRIGHT_PORT ? Number(process.env.BRIDGE_PLAYWRIGHT_PORT) : undefined
  };
}

async function syncCommand(args) {
  const sync = createSessionSync({ key: process.env.BRIDGE_SYNC_KEY, domains: list(process.env.BRIDGE_SYNC_DOMAINS), log: print });
  const [action, source, destination, ...more] = args;
  if (!source || !destination) throw new Error('Expected input and output paths');
  if (action === 'merge') {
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

async function routeCommand(args, settings) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    render: { type: 'boolean' }, api: { type: 'string' }, pc: { type: 'string' },
    pending: { type: 'boolean' }, retry: { type: 'string' }
  } });
  const queue = new FileQueue('data/queue');
  const router = createNodeRouter({
    local: settings.role, pcOrigins: settings.pcOrigins, queue,
    cloud: settings.cloud ? chromeAdapter(settings.cloud) : null,
    pc: settings.pc ? chromeAdapter(settings.pc, { profileSession: settings.profileSession }) : null
  });
  const [url] = positionals;
  if (positionals.length > 1 || ((values.pending || values.retry) && (url || values.render || values.api || values.pc)) ||
      (values.pending && values.retry)) throw new Error('Invalid route arguments');
  if (values.pending) return { status: 'ok', tickets: await queue.list() };
  if (values.retry) return router.retry(values.retry);
  return waterfall({ url, requirement: values.render ? 'render' : 'read', pcRequirement: values.pc },
    { browser: router.route, connector: connectorFor(values.api, url) });
}

async function main([command, ...args]) {
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(help);
    return;
  }
  const settings = config();
  const localEndpoint = settings[settings.role];
  if (command === 'sync') return syncCommand(args);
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
    print(results);
    if (results.some(result => !result.ok)) process.exitCode = 1;
    return;
  }
  if (command === 'browser') {
    const { values } = parseArgs({ args, options: { chrome: { type: 'string' }, port: { type: 'string' } } });
    const port = Number(values.port ?? (localEndpoint ? new URL(localEndpoint).port : 9222));
    const result = await launchChrome({ executable: values.chrome || 'google-chrome', port, role: settings.role, dataDirectory: 'data' });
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
