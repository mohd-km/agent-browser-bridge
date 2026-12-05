const referencePattern = /^vault:([a-z0-9][a-z0-9._-]{0,127}):password$/i;

export function createVaultFill({ resolve }) {
  // A page object must be unique to its browser target. Keep the guard after partial failures.
  const protectedPages = new WeakSet();
  return {
    async fill(page, reference, { origin }) {
      const match = typeof reference === 'string' && reference.match(referencePattern);
      if (!match) throw new Error('Invalid vault reference');
      try {
        const expected = new URL(origin);
        if (expected.protocol !== 'https:' || expected.origin !== origin || expected.username || expected.password) {
          throw new Error();
        }
        // The adapter must condition the fill on origin and password-field type in the same operation.
        const password = await resolve({ item: match[1], field: 'password', origin });
        if (typeof password !== 'string' || !password) throw new Error();
        protectedPages.add(page);
        await page.fillPassword({ origin, password });
      } catch {
        throw new Error('Vault fill failed');
      }
    },
    async snapshot(page, read) {
      if (protectedPages.has(page) || await page.hasFilledPassword() || protectedPages.has(page)) {
        throw new Error('Snapshot blocked on a page with a filled password field');
      }
      const result = await read(page);
      if (protectedPages.has(page) || await page.hasFilledPassword() || protectedPages.has(page)) {
        throw new Error('Snapshot blocked on a page with a filled password field');
      }
      return result;
    }
  };
}
