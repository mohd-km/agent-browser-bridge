import { webUrl } from './web-policy.js';

export const defaultTextBudget = 8_000;
const maxTextBudget = 100_000;

export function textBudget(value = defaultTextBudget) {
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxTextBudget) throw new Error('Invalid text budget');
  return limit;
}

export function budgetText(value, limit = defaultTextBudget) {
  limit = textBudget(limit);
  if (typeof value !== 'string' || value.length <= limit) return {};
  // Keep the result valid if the boundary lands in the middle of a surrogate pair.
  const text = value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  return { value: text, truncated: true };
}

export function createSiteFlows({ store = new Map(), now = Date.now } = {}) {
  function normalize({ url, selector }) {
    const target = webUrl(url);
    if (target.search || target.hash) throw new Error('Site flows require a URL without parameters');
    if (selector !== undefined && (typeof selector !== 'string' || !selector.trim() || selector.length > 200)) {
      throw new Error('Invalid site flow selector');
    }
    return { url: target.href, selector };
  }
  return {
    async remember(input, verify) {
      const flow = normalize(input);
      const result = await verify(flow);
      if (result?.status !== 'ok' || typeof result.value !== 'string' || !result.value.trim()) return false;
      await store.set(webUrl(flow.url).origin, { ...flow, verifiedAt: now() });
      return true;
    },
    async get(site) {
      const origin = webUrl(site).origin;
      const record = await store.get(origin);
      if (!record) return null;
      const flow = normalize(record);
      if (webUrl(flow.url).origin !== origin || !Number.isSafeInteger(record.verifiedAt)) {
        throw new Error('Invalid saved site flow');
      }
      return { ...flow, verifiedAt: record.verifiedAt };
    }
  };
}
