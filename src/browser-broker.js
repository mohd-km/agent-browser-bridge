import { approvedOrigin } from './node-router.js';
import { TabManager } from './tab-manager.js';
import { extractStructured, fillForm, waitAndVerify } from './browser-macros.js';

const macros = new Map(Object.entries({ extractStructured, fillForm, waitAndVerify }));

export function createBrowserBroker({ adapter, origins = [], leaseMs, now }) {
  const allowed = new Set(origins.map(approvedOrigin));
  const leases = new TabManager({
    leaseMs, now,
    adapter: {
      async openBackground({ origin }) {
        return { origin, page: await adapter.openIsolated(origin) };
      },
      close: ({ page }) => adapter.close(page)
    }
  });

  return {
    acquire(owner, url) {
      const origin = approvedOrigin(url);
      if (!allowed.has(origin)) throw new Error('Browser origin is not approved');
      return leases.acquire(owner, { origin });
    },
    renew: (id, owner) => leases.renew(id, owner),
    release: (id, owner) => leases.release(id, owner),
    cleanup: () => leases.cleanup(),
    async run(id, owner, action, items, options) {
      const macro = macros.get(action);
      if (!macro) throw new Error('Unknown browser macro');
      return leases.use(id, owner, async ({ origin, page }) => {
        try {
          return await adapter.withOrigin(page, origin, guarded => macro(guarded, items, options));
        } catch {
          throw new Error('Browser macro failed');
        }
      });
    }
  };
}
