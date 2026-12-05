import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const script = fileURLToPath(new URL('../src/setup.js', import.meta.url));

async function setup(cwd, answers) {
  const env = { ...process.env };
  delete env.BRIDGE_SYNC_KEY;
  const child = spawn(process.execPath, [script], { cwd, env, stdio: 'pipe' });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { output += chunk; });
  }
  child.stdin.end(answers);
  const [code] = await once(child, 'close');
  return { code, output };
}

test('wizard writes local settings, generates an unprinted key and preserves existing settings', async t => {
  const cwd = await mkdtemp(join(process.cwd(), '.test-setup-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const answers = 'pc\n\n\nhttps://workshop.example\nworkshop.example\ntrue\n';
  const first = await setup(cwd, answers);
  assert.equal(first.code, 0, first.output);
  const content = await readFile(join(cwd, '.env'), 'utf8');
  const config = parseEnv(content);
  assert.equal(config.BRIDGE_NODE, 'pc');
  assert.equal(config.BRIDGE_PC_CDP, 'http://127.0.0.1:9222');
  assert.equal(config.BRIDGE_PC_ORIGINS, 'https://workshop.example');
  assert.equal(config.BRIDGE_PC_PROFILE_SESSION, 'true');
  assert.equal(Buffer.from(config.BRIDGE_SYNC_KEY, 'base64').length, 32);
  assert.ok(!first.output.includes(config.BRIDGE_SYNC_KEY));
  assert.equal((await setup(cwd, answers)).code, 1);
  assert.equal(await readFile(join(cwd, '.env'), 'utf8'), content);
});
