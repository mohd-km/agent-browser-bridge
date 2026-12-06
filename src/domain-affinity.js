import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { webUrl } from './web-policy.js';

const lifetime = 30 * 24 * 60 * 60 * 1000;

export function createDomainAffinity(directory, { now = Date.now } = {}) {
  function recordPath(url) {
    const host = webUrl(url).hostname.replace(/\.$/, '');
    return join(directory, createHash('sha256').update(host).digest('hex') + '.json');
  }

  return {
    async get(url) {
      try {
        const { node, expiresAt } = JSON.parse(await readFile(recordPath(url), 'utf8')) ?? {};
        return ['cloud', 'pc'].includes(node) && Number.isSafeInteger(expiresAt) && expiresAt > now() ? node : null;
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
      }
    },
    async record(url, node) {
      if (!['cloud', 'pc'].includes(node)) throw new Error('Invalid browser node');
      const path = recordPath(url);
      const temporary = path + '.' + randomUUID();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temporary, JSON.stringify({ node, expiresAt: now() + lifetime }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    }
  };
}
