import { randomUUID } from 'node:crypto';

export class TabManager {
  #leases = new Map();

  constructor({ adapter, leaseMs = 30_000, now = Date.now }) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new RangeError('Lease must be positive');
    this.adapter = adapter;
    this.leaseMs = leaseMs;
    this.now = now;
  }

  async acquire(owner, options) {
    if (typeof owner !== 'string' || !owner.trim()) throw new TypeError('Expected an agent ID');
    const target = await this.adapter.openBackground(options);
    const id = randomUUID();
    this.#leases.set(id, { owner, target, expiresAt: this.now() + this.leaseMs, busy: false, closing: false });
    return id;
  }

  #owned(id, owner) {
    const lease = this.#leases.get(id);
    if (!lease || lease.owner !== owner) throw new Error('Tab lease belongs to another agent or is gone');
    return lease;
  }

  async use(id, owner, operation) {
    const lease = this.#owned(id, owner);
    if (lease.busy || lease.closing || lease.expiresAt <= this.now()) throw new Error('Tab lease is busy or expired');
    lease.busy = true;
    try {
      return await operation(lease.target);
    } finally {
      lease.busy = false;
    }
  }

  renew(id, owner) {
    const lease = this.#owned(id, owner);
    if (lease.closing || lease.expiresAt <= this.now()) throw new Error('Tab lease is expired');
    lease.expiresAt = this.now() + this.leaseMs;
    return lease.expiresAt;
  }

  async release(id, owner) {
    const lease = this.#owned(id, owner);
    if (lease.busy || lease.closing) return false;
    lease.closing = true;
    try {
      await this.adapter.close(lease.target);
      this.#leases.delete(id);
      return true;
    } catch (error) {
      // Keep failed cleanup visible and eligible for retry, and prevent further use.
      lease.expiresAt = 0;
      throw error;
    } finally {
      lease.closing = false;
    }
  }

  async cleanup() {
    const expired = this.list().filter(lease => !lease.busy && !lease.closing && lease.expiresAt <= this.now());
    const outcomes = await Promise.allSettled(expired.map(({ id, owner }) => this.release(id, owner)));
    return { closed: outcomes.filter(outcome => outcome.status === 'fulfilled' && outcome.value).length,
      failed: outcomes.filter(outcome => outcome.status === 'rejected').length };
  }

  list() {
    return [...this.#leases].map(([id, { owner, expiresAt, busy, closing }]) => ({ id, owner, expiresAt, busy, closing }));
  }
}
