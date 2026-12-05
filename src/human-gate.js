import { randomUUID } from 'node:crypto';
import { webUrl } from './web-policy.js';

const gateTypes = new Set(['captcha', 'two-factor', 'payment']);
const handoffMs = 2 * 60_000;

export function detectHumanGate({ text = '', captcha = false, twoFactor = false, payment = false }) {
  if (payment || /\b(?:confirm (?:your )?payment|approve (?:this |the |your )?transaction|authenticate (?:your )?payment)\b/i.test(text)) {
    return 'payment';
  }
  if (captcha || /\b(?:verify (?:that )?you are human|checking your browser|complete the captcha)\b/i.test(text)) {
    return 'captcha';
  }
  if (twoFactor || /\b(?:enter (?:the |your )?(?:verification|authentication|one-time) code|approve (?:your |this )?sign[ -]?in|two[ -]factor authentication required)\b/i.test(text)) {
    return 'two-factor';
  }
  return null;
}

export function createHumanGate({ now = Date.now } = {}) {
  const active = new Map();
  function prune() {
    for (const [token, event] of active) {
      if (event.expiresAt <= now()) active.delete(token);
    }
  }
  return {
    handoff({ gate, url, target }) {
      if (!gateTypes.has(gate) || typeof target !== 'string' || !target) throw new Error('Invalid human gate');
      prune();
      const event = Object.freeze({
        event: 'open-local-live-view', gate, origin: webUrl(url).origin, target,
        token: randomUUID(), expiresAt: now() + handoffMs
      });
      active.set(event.token, event);
      return event;
    },
    async resume(token, target, recheck) {
      prune();
      const event = active.get(token);
      if (!event || event.target !== target) return false;
      active.delete(token);
      const page = await recheck();
      let origin;
      try {
        origin = webUrl(page?.url).origin;
      } catch {
        return false;
      }
      return now() < event.expiresAt && origin === event.origin && !detectHumanGate(page);
    },
    cancel(token) {
      active.delete(token);
    }
  };
}
