import { createVaultFill } from './vault-fill.js';

const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function hostOf(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// profiles: { personal: { domains, userDataDir, cdpPort, vaultItems? }, work: { ... } }
// vault: { resolve({ profile, item, field, origin }) } supplied by you (any password manager).
export function createProfileRouter({ profiles, defaultProfile, vault } = {}) {
  const entries = Object.entries(profiles ?? {});
  if (!entries.length) throw new Error('At least one profile is required');
  const dirs = new Set();
  const ports = new Set();
  const owners = new Map();
  const table = new Map();
  for (const [name, config] of entries) {
    if (!namePattern.test(name)) throw new Error(`Invalid profile name: ${name}`);
    const { userDataDir, cdpPort, domains = [], vaultItems } = config;
    if (!userDataDir || !Number.isInteger(cdpPort)) throw new Error(`Profile ${name} needs userDataDir and cdpPort`);
    if (dirs.has(userDataDir) || ports.has(cdpPort)) throw new Error(`Profile ${name} must not share a directory or port`);
    dirs.add(userDataDir);
    ports.add(cdpPort);
    const list = domains.map(domain => domain.toLowerCase());
    for (const domain of list) {
      if (owners.has(domain)) throw new Error(`Domain ${domain} is claimed by two profiles`);
      owners.set(domain, name);
    }
    table.set(name, Object.freeze({
      name, userDataDir, cdpPort, cdpUrl: `http://127.0.0.1:${cdpPort}`, domains: list,
      vaultItems: vaultItems ? new Set(vaultItems) : null
    }));
  }
  const fallback = defaultProfile ?? entries[0][0];
  if (!table.has(fallback)) throw new Error(`Unknown default profile: ${fallback}`);

  function select({ url, profile } = {}) {
    if (profile) {
      if (!table.has(profile)) throw new Error(`Unknown profile: ${profile}`);
      return table.get(profile);
    }
    const host = hostOf(url);
    if (host) {
      for (let part = host; part.includes('.'); part = part.slice(part.indexOf('.') + 1)) {
        if (owners.has(part)) return table.get(owners.get(part));
      }
    }
    return table.get(fallback);
  }

  const fills = new Map();
  async function inject(page, { url, profile, reference }) {
    const chosen = select({ url, profile });
    if (!vault?.resolve) throw new Error('A vault adapter is required');
    const item = /^vault:([^:]+):password$/i.exec(reference ?? '')?.[1];
    if (chosen.vaultItems && !chosen.vaultItems.has(item)) throw new Error('Vault item not allowed for this profile');
    if (!fills.has(chosen.name)) {
      fills.set(chosen.name, createVaultFill({ resolve: args => vault.resolve({ ...args, profile: chosen.name }) }));
    }
    await fills.get(chosen.name).fill(page, reference, { origin: new URL(url).origin });
    return chosen.name;
  }

  return { select, inject, names: () => [...table.keys()] };
}

export function profilesFromJson(text, { userDataRoot } = {}) {
  const parsed = JSON.parse(text);
  const out = {};
  let port = parsed.basePort ?? 9301;
  for (const [name, config] of Object.entries(parsed.profiles ?? {})) {
    out[name] = {
      domains: config.domains ?? [],
      cdpPort: config.cdpPort ?? port++,
      userDataDir: config.userDataDir ?? `${userDataRoot ?? 'data/profiles'}/${name}`,
      ...(config.vaultItems && { vaultItems: config.vaultItems })
    };
  }
  return { profiles: out, defaultProfile: parsed.defaultProfile };
}

// Reads BRIDGE_PROFILES_FILE (JSON) and BRIDGE_DEFAULT_PROFILE. Returns null when no file is set.
export function profileRouterFromEnv(env = process.env, { vault, readFile } = {}) {
  if (!env.BRIDGE_PROFILES_FILE) return null;
  const { profiles, defaultProfile } = profilesFromJson(readFile(env.BRIDGE_PROFILES_FILE), {
    userDataRoot: env.BRIDGE_PROFILES_ROOT || undefined
  });
  return createProfileRouter({ profiles, defaultProfile: env.BRIDGE_DEFAULT_PROFILE || defaultProfile, vault });
}
