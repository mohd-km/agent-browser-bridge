import { webUrl } from './web-policy.js';

const ttl = 15 * 60_000;
// Scan the entire message and sender before extracting anything. There is no allowlist override.
const financial = /\b(?:\w*bank\w*|card\w*|credit|debit|wire\w*|wallet\w*|pay\w*|transaction\w*|transfer\w*|purchase\w*|checkout|billing|invoice\w*|refund\w*|withdraw\w*|deposit\w*|merchant\w*|beneficiar\w*|remitt\w*|3[ -]?d[ -]?secure|cvv|cvc|iban|swift)\b/i;
const login = /\b(?:sign[ -]?in|log[ -]?in)\b/i;
const codePattern = /\b(?:one[ -]time (?:code|password|passcode)|otp|(?:verification|security|login|sign-in) code|code)\b[\s:=#-]*(?:is\b[\s:=#-]*)?(\d{4,8})\b/gi;

export function createOtpInbox({ sendersBySite, now = Date.now } = {}) {
  const trusted = new Map(Object.entries(sendersBySite ?? {}).map(([site, senders]) => [
    webUrl(site).origin, new Set(senders.map(sender => sender.trim().toLowerCase()))
  ]));
  const pending = new Map();
  function remove(site) {
    clearTimeout(pending.get(site)?.timer);
    pending.delete(site);
  }
  function prune() {
    for (const [site, { expiresAt }] of pending) {
      if (expiresAt <= now()) remove(site);
    }
  }
  return {
    ingest({ sender, body, site, receivedAt = now() }) {
      prune();
      if (typeof sender !== 'string' || typeof body !== 'string' || body.length > 16_384 ||
          !Number.isSafeInteger(receivedAt) || receivedAt > now() || receivedAt + ttl <= now()) return false;
      let origin;
      try {
        origin = webUrl(site).origin;
      } catch {
        return false;
      }
      const normalizedSender = sender.trim().toLowerCase();
      const message = body.normalize('NFKC').replace(/\p{Cf}/gu, '');
      const content = [sender, message, origin].join(' ').normalize('NFKC').replace(/\p{Cf}/gu, '');
      if (financial.test(content) || !trusted.get(origin)?.has(normalizedSender) || !login.test(message)) return false;
      const codes = [...message.matchAll(codePattern)];
      if (codes.length !== 1 || pending.get(origin)?.expiresAt > receivedAt + ttl) return false;
      remove(origin);
      const expiresAt = receivedAt + ttl;
      const timer = setTimeout(() => remove(origin), Math.max(0, expiresAt - now())).unref();
      pending.set(origin, { sender: normalizedSender, code: codes[0][1], site: origin, expiresAt, timer });
      return true;
    },
    take(site) {
      prune();
      const origin = webUrl(site).origin;
      const entry = pending.get(origin);
      if (!entry) return null;
      remove(origin);
      return { sender: entry.sender, code: entry.code, site: entry.site };
    }
  };
}
