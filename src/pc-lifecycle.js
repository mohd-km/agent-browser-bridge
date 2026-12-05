import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

export const pcChromeFlags = Object.freeze([
  '--renderer-process-limit=3',
  '--disk-cache-size=100000000'
]);

export function createPcLifecycle({ snapshot = async () => {}, close, now = Date.now } = {}) {
  let changedAt = now();
  let activeAt = changedAt;
  let previousTabs;
  let shuttingDown;

  function stop(reason) {
    // Share an in-flight close across timer and signal handlers. Retry if the snapshot or close fails.
    shuttingDown ??= (async () => {
      await snapshot();
      await close();
      return reason;
    })().catch(error => {
      shuttingDown = undefined;
      throw error;
    });
    return shuttingDown;
  }

  return {
    stop,
    async observe({ tabs, active }) {
      if (shuttingDown) return shuttingDown;
      const signature = JSON.stringify(tabs.map(({ id, url }) => JSON.stringify([id, url])).sort());
      const time = now();
      if (signature !== previousTabs) {
        changedAt = activeAt = time;
        previousTabs = signature;
      }
      if (active) activeAt = time;
      if (time - activeAt >= 10 * 60_000) return stop('idle');
      if (time - changedAt >= 30 * 60_000) return stop('unchanged-tabs');
      return null;
    }
  };
}

export function pcCookieParams(cookie) {
  const { domain, sameSite, expires, ...fields } = cookie;
  return {
    ...fields,
    // CDP infers Secure from an HTTPS URL even if secure is explicitly false.
    ...(domain.startsWith('.') ? { domain } : { url: (cookie.secure ? 'https://' : 'http://') + domain }),
    ...(sameSite && { sameSite })
  };
}

export function createCookieSnapshot({ path, sync, readCookies, writeCookies, now = Date.now }) {
  return {
    async save() {
      const records = (await readCookies()).filter(cookie => cookie.session).map(cookie => ({
        cookie, node: 'pc', updatedAt: now()
      }));
      const temporary = path + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, sync.seal(records), { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async restore() {
      const envelope = await readFile(path, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (envelope === null) return 0;
      const cookies = sync.live(sync.open(envelope), now());
      if (cookies.length) await writeCookies(cookies);
      await rm(path);
      return cookies.length;
    }
  };
}
