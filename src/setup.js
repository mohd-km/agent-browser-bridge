import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { loopbackEndpoint } from './doctor.js';
import { createSessionSync } from './session-sync.js';
import { approvedOrigin } from './node-router.js';

const lines = createInterface({ input: process.stdin, output: process.stdout });
const input = lines[Symbol.asyncIterator]();

async function ask(question, fallback = '') {
  process.stdout.write(question + (fallback ? ' [' + fallback + ']' : '') + ' ');
  const answer = await input.next();
  if (answer.done) throw new Error('Setup was interrupted');
  return answer.value.trim() || fallback;
}

try {
  const role = await ask('Local browser role (cloud or pc)?', 'cloud');
  if (!['cloud', 'pc'].includes(role)) throw new Error('Choose cloud or pc');
  const cloud = await ask('Cloud CDP loopback URL?', role === 'cloud' ? 'http://127.0.0.1:9222' : '');
  const pc = await ask('PC CDP loopback URL?', role === 'pc' ? 'http://127.0.0.1:9222' : '');
  const origins = await ask('Approved PC origins (comma-separated, blank to disable)?');
  const domains = await ask('Cookie sync domains (comma-separated, blank to disable)?');
  const session = await ask('Use the dedicated PC profile session (true or false)?', 'false');
  if (!['true', 'false'].includes(session)) throw new Error('Choose true or false');
  const key = domains ? process.env.BRIDGE_SYNC_KEY || randomBytes(32).toString('base64') : '';
  if (domains) createSessionSync({ key, domains: domains.split(',').map(value => value.trim()) });
  const settings = {
    BRIDGE_NODE: role,
    BRIDGE_CLOUD_CDP: cloud ? loopbackEndpoint(cloud) : '',
    BRIDGE_PC_CDP: pc ? loopbackEndpoint(pc) : '',
    BRIDGE_PC_ORIGINS: origins ? origins.split(',').map(value => approvedOrigin(value.trim())).join(',') : '',
    BRIDGE_PC_PROFILE_SESSION: session,
    BRIDGE_SYNC_DOMAINS: domains.split(',').map(value => value.trim()).join(','),
    BRIDGE_SYNC_KEY: key
  };
  await writeFile('.env', Object.entries(settings).map(([name, value]) => name + '=' + value).join('\n') + '\n',
    { flag: 'wx', mode: 0o600 });
  console.log('Saved .env. Keep the session key local to your trusted nodes.');
} catch (error) {
  console.error(error.code === 'EEXIST' ? '.env already exists. Edit it directly.' :
    'Setup stopped. Check the role, loopback URLs, allowed domains, and input.');
  process.exitCode = 1;
} finally {
  lines.close();
}
