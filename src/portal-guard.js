import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { webUrl } from './web-policy.js';

export const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
export const DEFAULT_STRIKE_LIMIT = 2;

const MAX_STRIKES_PER_HOST = 20;
const SKIP_REASONS = new Set(['portal-blocklist', 'circuit-breaker', 'cooldown']);
const STRIKE_PATTERN = /\b(?:login(?:[ -](?:page|gate|wall|required))?|http\s*403|access\s+denied|sign.?in\s+required|captcha)\b/i;

function normalizeHost(url) {
  return webUrl(url).hostname.toLowerCase().replace(/\.$/, '');
}

function normalizeEntry(entry) {
  if (typeof entry === 'string') {
    const domain = entry.trim().toLowerCase();
    return domain ? { domain, reason: 'blocked', action: 'skip_automated_browser' } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const domain = String(entry.domain ?? '').trim().toLowerCase();
  if (!domain) return null;
  return {
    domain,
    reason: String(entry.reason || 'blocked'),
    action: String(entry.action || 'skip_automated_browser')
  };
}

function domainMatches(host, pattern) {
  if (pattern.endsWith('.')) {
    return host.startsWith(pattern) || host.includes('.' + pattern);
  }
  return host === pattern || host.endsWith('.' + pattern);
}

export function isStrikeOutcome(result) {
  if (!result || typeof result !== 'object') return false;
  if (SKIP_REASONS.has(result.reason)) return false;
  if (result.httpStatus === 403) return true;
  if (result.status === 'action-required' && (
    result.reason === 'access-restricted' ||
    result.reason === 'page-requires-human' ||
    result.gate === 'captcha' ||
    result.signal === 'bot-check'
  )) {
    return true;
  }
  const text = [result.outcome, result.detail].filter(value => typeof value === 'string').join(' ');
  return Boolean(text && STRIKE_PATTERN.test(text));
}

export async function loadBlocklist(filePath) {
  if (!filePath) return [];
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.blocked_domains;
    if (!Array.isArray(list)) return [];
    return list.map(normalizeEntry).filter(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createPortalGuard({
  blockedDomains = [],
  strikeLimit = DEFAULT_STRIKE_LIMIT,
  windowMs = DEFAULT_WINDOW_MS,
  now = Date.now,
  state = new Map()
} = {}) {
  if (!Number.isInteger(strikeLimit) || strikeLimit < 1) throw new RangeError('strikeLimit must be a positive integer');
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new RangeError('windowMs must be a positive number');
  const entries = blockedDomains.map(normalizeEntry).filter(Boolean);

  function prune(host) {
    const cutoff = now() - windowMs;
    const current = state.get(host) ?? [];
    const active = current.filter(ts => typeof ts === 'number' && ts > cutoff);
    if (active.length) state.set(host, active);
    else state.delete(host);
    return active;
  }

  function check(url) {
    const host = normalizeHost(url);
    for (const entry of entries) {
      if (domainMatches(host, entry.domain)) {
        return {
          allowed: false,
          status: 'action-required',
          reason: 'portal-blocklist',
          host,
          domain: entry.domain,
          detail: entry.reason,
          action: entry.action
        };
      }
    }
    const active = prune(host);
    if (active.length >= strikeLimit) {
      const until = active[active.length - strikeLimit] + windowMs;
      return {
        allowed: false,
        status: 'action-required',
        reason: 'circuit-breaker',
        host,
        strikes: active.length,
        windowMs,
        until,
        retryAfterMs: Math.max(0, until - now()),
        action: 'skip_automated_browser'
      };
    }
    return { allowed: true, status: 'ok', host, strikes: active.length };
  }

  function observe(url, result) {
    if (!isStrikeOutcome(result)) return { recorded: false, tripped: false };
    const host = normalizeHost(url);
    const active = prune(host);
    active.push(now());
    const trimmed = active.slice(-MAX_STRIKES_PER_HOST);
    state.set(host, trimmed);
    return { recorded: true, host, strikes: trimmed.length, tripped: trimmed.length >= strikeLimit };
  }

  function reset(url) {
    const host = normalizeHost(url);
    state.delete(host);
  }

  return { check, observe, reset };
}

export async function withPortalGuardState(directory, work) {
  const path = join(directory, 'portal-guard-state.json');
  const lock = path + '.lock';
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') return { status: 'unavailable', reason: 'portal-guard-state-busy' };
    throw error;
  }
  const temporary = join(lock, randomUUID() + '.tmp');
  try {
    const state = new Map();
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        for (const [host, strikes] of Object.entries(parsed)) {
          if (Array.isArray(strikes)) {
            state.set(host, strikes.filter(ts => typeof ts === 'number' && Number.isFinite(ts)));
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      return await work(state);
    } finally {
      const out = Object.fromEntries(state.entries());
      await writeFile(temporary, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
      await rename(temporary, path);
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
