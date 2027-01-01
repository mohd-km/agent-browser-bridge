import assert from 'node:assert/strict';
import test from 'node:test';
import { createExecutionLadder } from '../src/execution-ladder.js';

const task = { url: 'https://workshop.example/report', domains: ['workshop.example'] };
const stop = () => assert.fail('Unexpected stage');

test('official API answers first and nothing else runs', async () => {
  const ladder = createExecutionLadder({ api: async () => ({ status: 'ok', value: 1 }), cloudBrowser: stop, pcBrowser: stop });
  const result = await ladder.run(task);
  assert.equal(result.stage, 'api');
  assert.deepEqual(result.trail.map(step => step.stage), ['api']);
});

test('cloud browser runs when the API is unavailable', async () => {
  const ladder = createExecutionLadder({
    api: async () => { throw new Error('offline'); },
    cloudBrowser: async () => ({ status: 'ok', value: 'page' }), pcBrowser: stop
  });
  const result = await ladder.run(task);
  assert.equal(result.stage, 'cloud-browser');
  assert.equal(result.trail[0].reason, 'adapter-error');
});

test('anti-bot wall hands off to the PC: reserve, then sync, then launch, then release', async () => {
  const order = [];
  const ladder = createExecutionLadder({
    cloudBrowser: async () => ({ status: 'action-required', reason: 'bot-check' }),
    reserveSlot: async () => { order.push('reserve'); return { id: 's1' }; },
    syncCookies: async ({ slot }) => { order.push(`sync:${slot.id}`); },
    pcBrowser: async (_, { slot }) => { order.push(`pc:${slot.id}`); return { status: 'ok', value: 'home-ip page' }; },
    releaseSlot: async () => { order.push('release'); }
  });
  const result = await ladder.run(task);
  assert.equal(result.stage, 'pc-handoff');
  assert.deepEqual(order, ['reserve', 'sync:s1', 'pc:s1', 'release']);
});

test('slot is released even when the PC browser throws', async () => {
  let released = false;
  const ladder = createExecutionLadder({
    cloudBrowser: async () => ({ status: 'action-required', gate: 'captcha' }),
    reserveSlot: async () => ({ id: 's2' }), releaseSlot: async () => { released = true; },
    pcBrowser: async () => { throw new Error('crash'); }
  });
  const result = await ladder.run(task);
  assert.equal(released, true);
  assert.equal(result.stage, 'human');
  assert.equal(result.gate, 'captcha');
});

test('a captcha that survives the PC handoff escalates to a human', async () => {
  const ladder = createExecutionLadder({
    cloudBrowser: async () => ({ status: 'action-required', reason: 'captcha' }),
    pcBrowser: async () => ({ status: 'action-required', gate: 'captcha' })
  });
  const result = await ladder.run(task);
  assert.equal(result.stage, 'human');
  assert.deepEqual(result.trail.map(step => step.stage), ['cloud-browser', 'pc-handoff', 'human']);
});

test('two-factor, payment and irreversible actions skip automation', async () => {
  const ladder = createExecutionLadder({ api: stop, cloudBrowser: stop, pcBrowser: stop });
  for (const gate of ['two-factor', 'payment']) {
    assert.equal((await ladder.run({ ...task, gate })).gate, gate);
  }
  assert.equal((await ladder.run({ ...task, irreversible: true })).gate, 'irreversible-delete');
});

test('a gate reported by the cloud browser never reaches the PC', async () => {
  const ladder = createExecutionLadder({
    cloudBrowser: async () => ({ status: 'action-required', gate: 'two-factor' }), pcBrowser: stop
  });
  assert.equal((await ladder.run(task)).gate, 'two-factor');
});

test('an ordinary failure is reported without a human', async () => {
  const ladder = createExecutionLadder({ api: async () => ({ status: 'unavailable' }), cloudBrowser: async () => ({ status: 'unavailable' }) });
  assert.equal((await ladder.run(task)).reason, 'no-usable-route');
});
