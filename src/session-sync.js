import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';

const context = Buffer.from('agent-browser-bridge:session:v1');
const cookieName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const nodeName = /^[a-zA-Z0-9_-]{1,64}$/;

function domain(value) {
  if (typeof value !== 'string' || /[:/@?#\s]/.test(value)) return '';
  const ascii = domainToASCII(value.toLowerCase());
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(ascii) ? ascii : '';
}

function matcher(domains) {
  const rules = domains.map(entry => {
    const wildcard = entry.startsWith('*.');
    const host = domain(wildcard ? entry.slice(2) : entry);
    if (!host) throw new Error('Invalid sync domain');
    return { wildcard, host };
  });
  return (host, includesSubdomains) => {
    const matchesHost = rules.some(rule => rule.wildcard ? host.endsWith('.' + rule.host) : host === rule.host);
    const matchesTree = rules.some(rule => rule.wildcard && (host === rule.host || host.endsWith('.' + rule.host)));
    return matchesHost && (!includesSubdomains || matchesTree);
  };
}

function normalize(record, allowed) {
  const raw = record?.cookie;
  if (!raw || typeof raw.domain !== 'string') throw new Error('Invalid cookie record');
  const scope = raw.domain.startsWith('.') || raw.hostOnly === false;
  const host = domain(raw.domain.replace(/^\./, ''));
  if (!host) throw new Error('Invalid cookie domain');
  // Domain cookies reach subdomains. A wildcard for the same base has to authorize that scope.
  if (!allowed(host, scope)) return null;
  if (raw.partitionKey || raw.partitioned) return null;
  if (typeof raw.name !== 'string' || !cookieName.test(raw.name) ||
      typeof raw.path !== 'string' || !raw.path.startsWith('/') || /[\x00-\x1f\x7f;]/.test(raw.path) ||
      !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0 ||
      typeof record.node !== 'string' || !nodeName.test(record.node)) throw new Error('Invalid cookie record');

  const cookie = { name: raw.name, domain: (scope ? '.' : '') + host, path: raw.path };
  if (record.deleted === true) {
    if (record.valueDigest !== undefined && !/^[a-f0-9]{64}$/.test(record.valueDigest)) {
      throw new Error('Invalid cookie removal digest');
    }
    return { cookie, updatedAt: record.updatedAt, node: record.node, deleted: true,
      ...(record.valueDigest && { valueDigest: record.valueDigest }) };
  }
  if (typeof raw.value !== 'string' || /[\x00-\x1f\x7f;]/.test(raw.value)) throw new Error('Invalid cookie value');
  const expires = raw.session ? null : (raw.expires ?? raw.expirationDate ?? null);
  if (expires !== null && !Number.isFinite(expires)) throw new Error('Invalid cookie expiration');
  return {
    cookie: {
      ...cookie, value: raw.value, httpOnly: raw.httpOnly === true, secure: raw.secure === true,
      sameSite: ['Strict', 'Lax', 'None'].find(value => value.toLowerCase() === String(raw.sameSite).toLowerCase()) ?? null,
      expires: expires > 0 ? expires : null
    },
    updatedAt: record.updatedAt, node: record.node, deleted: false
  };
}

function storageOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || !domain(url.hostname)) throw new Error('Expected an exact HTTPS storage origin');
  return url.origin;
}

function normalizeStorage(record, allowed) {
  const origin = storageOrigin(record.storage.origin);
  if (!allowed.has(origin)) return null;
  if (!Array.isArray(record.storage.items) || record.storage.items.length > 2000 || !Number.isSafeInteger(record.updatedAt) || record.updatedAt < 0 ||
      typeof record.node !== 'string' || !nodeName.test(record.node)) throw new Error('Invalid storage record');
  const items = new Map();
  let bytes = 0;
  for (const { name, value } of record.storage.items) {
    if (typeof name !== 'string' || !name || typeof value !== 'string' || items.has(name)) {
      throw new Error('Invalid storage item');
    }
    const size = Buffer.byteLength(name) + Buffer.byteLength(value);
    bytes += size;
    if (size > 100_000 || bytes > 1_000_000) throw new Error('Storage limit exceeded');
    items.set(name, value);
  }
  return { storage: { origin, items: [...items.keys()].sort().map(name => ({ name, value: items.get(name) })) },
    updatedAt: record.updatedAt, node: record.node, deleted: false };
}

function cookieId({ name, domain, path }) {
  return JSON.stringify([domain.replace(/^\./, ''), path, name]);
}

export function cookieValueDigest(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function compare(a, b) {
  return a.updatedAt - b.updatedAt || Number(a.deleted) - Number(b.deleted) ||
    (a.node > b.node ? 1 : a.node < b.node ? -1 : 0) ||
    (JSON.stringify(a) > JSON.stringify(b) ? 1 : JSON.stringify(a) === JSON.stringify(b) ? 0 : -1);
}

function keyBytes(input) {
  if (typeof input === 'string' && !/^[A-Za-z0-9+/]{43}=$/.test(input)) {
    throw new Error('Sync requires a 32-byte base64 key');
  }
  const bytes = typeof input === 'string' ? Buffer.from(input, 'base64') : input;
  if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new Error('Sync requires a 32-byte base64 key');
  return Buffer.from(bytes);
}

// Only fixed event names and numeric counts cross the logging boundary.
function emit(log, event, count) {
  log({ event, count, details: '[redacted]' });
}

export function createSessionSync({ key, domains, storageOrigins = [], log = () => {} }) {
  const bytes = keyBytes(key);
  const allowed = matcher(domains);
  const allowedStorage = new Set(storageOrigins.map(storageOrigin));

  function merge(...replicas) {
    const best = new Map();
    for (const records of replicas) {
      if (!Array.isArray(records)) throw new Error('Expected cookie records');
      for (const raw of records) {
        const record = raw?.storage ? normalizeStorage(raw, allowedStorage) : normalize(raw, allowed);
        if (!record) continue;
        const id = record.cookie ? cookieId(record.cookie) : record.storage.origin;
        const old = best.get(id);
        if (!old || compare(record, old) > 0) best.set(id, record);
      }
    }
    return [...best.keys()].sort().map(id => best.get(id));
  }

  return {
    merge,
    live(records, now = Date.now()) {
      return merge(records).filter(({ cookie, deleted }) =>
        cookie && !deleted && (cookie.expires === null || cookie.expires * 1000 > now)).map(record => record.cookie);
    },
    storage(records) {
      return merge(records).filter(record => record.storage).map(record => record.storage);
    },
    ops(local, ...peers) {
      const current = new Map(merge(local).filter(record => record.cookie).map(record => [cookieId(record.cookie), record]));
      const ops = { set: [], remove: [] };
      for (const winner of merge(local, ...peers)) {
        if (!winner.cookie) continue;
        const previous = current.get(cookieId(winner.cookie));
        if (previous && compare(winner, previous) <= 0) continue;
        if (winner.deleted) {
          if (previous && !previous.deleted && winner.cookie.domain === previous.cookie.domain) {
            const valueDigest = cookieValueDigest(previous.cookie.value);
            if (winner.valueDigest === valueDigest) ops.remove.push({ ...winner.cookie, valueDigest });
          }
        } else if (winner.cookie.expires === null || winner.cookie.expires * 1000 > Date.now()) {
          ops.set.push(winner.cookie);
        }
      }
      return ops;
    },
    seal(records) {
      const filtered = merge(records);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', bytes, iv);
      cipher.setAAD(context);
      const data = Buffer.concat([cipher.update(JSON.stringify(filtered), 'utf8'), cipher.final()]);
      emit(log, 'session-sealed', filtered.length);
      return JSON.stringify({ version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
    },
    open(envelope) {
      let records;
      try {
        const { version, iv, tag, data } = JSON.parse(envelope);
        if (version !== 1 || typeof iv !== 'string' || typeof tag !== 'string' || typeof data !== 'string' ||
            Buffer.from(iv, 'base64').length !== 12 || Buffer.from(tag, 'base64').length !== 16) throw new Error();
        const decipher = createDecipheriv('aes-256-gcm', bytes, Buffer.from(iv, 'base64'));
        decipher.setAAD(context);
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        const plaintext = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
        records = merge(JSON.parse(plaintext.toString('utf8')));
      } catch {
        emit(log, 'session-rejected', 0);
        throw new Error('Invalid or unauthenticated session envelope');
      }
      emit(log, 'session-opened', records.length);
      return records;
    }
  };
}
