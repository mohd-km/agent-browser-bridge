import assert from 'node:assert/strict';
import test from 'node:test';
import { createProfileRouter, profilesFromJson } from '../src/profile-router.js';

const profiles = {
  personal: { domains: ['family.example'], userDataDir: '/tmp/p', cdpPort: 9301 },
  work: { domains: ['workshop.example'], userDataDir: '/tmp/w', cdpPort: 9302, vaultItems: ['workshop'] }
};

test('routes by exact host and subdomain, with a default fallback', () => {
  const router = createProfileRouter({ profiles, defaultProfile: 'personal' });
  assert.equal(router.select({ url: 'https://workshop.example/a' }).name, 'work');
  assert.equal(router.select({ url: 'https://app.workshop.example/a' }).name, 'work');
  assert.equal(router.select({ url: 'https://other.example/' }).name, 'personal');
  assert.equal(router.select({ url: 'https://workshop.example/', profile: 'personal' }).cdpUrl, 'http://127.0.0.1:9301');
  assert.throws(() => router.select({ profile: 'missing' }));
});

test('profiles must be isolated', () => {
  assert.throws(() => createProfileRouter({ profiles: { a: { userDataDir: 'x', cdpPort: 1 }, b: { userDataDir: 'x', cdpPort: 2 } } }));
  assert.throws(() => createProfileRouter({ profiles: { a: { userDataDir: 'x', cdpPort: 1 }, b: { userDataDir: 'y', cdpPort: 1 } } }));
  assert.throws(() => createProfileRouter({ profiles: {
    a: { userDataDir: 'x', cdpPort: 1, domains: ['d.example'] }, b: { userDataDir: 'y', cdpPort: 2, domains: ['d.example'] } } }));
});

test('vault injection is scoped to the selected profile and its allowlist', async () => {
  const calls = [];
  const router = createProfileRouter({ profiles, vault: { resolve: async args => { calls.push(args); return 'secret'; } } });
  let filled;
  const page = { fillPassword: async value => { filled = value; } };
  const name = await router.inject(page, { url: 'https://workshop.example/login', reference: 'vault:workshop:password' });
  assert.equal(name, 'work');
  assert.equal(calls[0].profile, 'work');
  assert.equal(filled.origin, 'https://workshop.example');
  await assert.rejects(router.inject(page, { url: 'https://workshop.example/', reference: 'vault:personal-bank:password' }), /not allowed/);
});

test('profiles load from JSON with generated ports and directories', () => {
  const { profiles: loaded, defaultProfile } = profilesFromJson(JSON.stringify({
    defaultProfile: 'b', profiles: { a: { domains: ['a.example'] }, b: {} }
  }), { userDataRoot: '/var/profiles' });
  assert.equal(loaded.a.cdpPort, 9301);
  assert.equal(loaded.b.userDataDir, '/var/profiles/b');
  assert.equal(createProfileRouter({ profiles: loaded, defaultProfile }).select({ url: 'https://z.example' }).name, 'b');
});

test('environment settings build the router', async () => {
  const { profileRouterFromEnv } = await import('../src/profile-router.js');
  assert.equal(profileRouterFromEnv({}), null);
  const router = profileRouterFromEnv(
    { BRIDGE_PROFILES_FILE: 'profiles.json', BRIDGE_DEFAULT_PROFILE: 'work' },
    { readFile: () => JSON.stringify({ profiles: { personal: {}, work: { domains: ['workshop.example'] } } }) }
  );
  assert.equal(router.select({ url: 'https://unknown.example' }).name, 'work');
});
