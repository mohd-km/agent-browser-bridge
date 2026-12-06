import { detectHumanGate } from './human-gate.js';
import { budgetText } from './site-flows.js';
import { routeSignal } from './split-routing.js';
import { accessBlocked, actionPage, webUrl } from './web-policy.js';

export { accessBlocked, actionPage, webUrl } from './web-policy.js';

function asText(html) {
  return html
    .replace(/<!--[^]*?-->/g, ' ')
    .replace(/<(script|style|template|noscript)\b[^>]*>[^]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(amp|gt|lt|quot|apos|nbsp|#39);/g, (_, name) => ({
      amp: '&', gt: '>', lt: '<', quot: '"', apos: "'", nbsp: ' ', '#39': "'"
    })[name])
    .replace(/\s+/g, ' ').trim();
}

async function boundedBody(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) return null;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function httpReader({ fetcher = fetch, timeoutMs = 8000, maxBytes = 512 * 1024 } = {}) {
  return async ({ url }) => {
    const origin = webUrl(url).origin;
    const requestSignal = AbortSignal.timeout(timeoutMs);
    let response;
    for (let redirects = 0; redirects <= 4; redirects++) {
      response = await fetcher(url, { signal: requestSignal, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || redirects === 4) return { status: 'unavailable', reason: 'redirect-limit' };
      const target = webUrl(new URL(location, url));
      if (target.origin !== origin) return { status: 'action-required', reason: 'cross-origin-redirect' };
      url = target.href;
    }

    if (!response.ok && ![403, 451].includes(response.status)) {
      await response.body?.cancel();
      return accessBlocked(response.status)
        ? { status: 'action-required', reason: 'access-restricted', httpStatus: response.status, ...(response.status === 429 && { signal: 'rate-limit' }) }
        : { status: 'unavailable', reason: 'http-status', httpStatus: response.status };
    }
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || '';
    if (!response.ok && !type.startsWith('text/')) {
      await response.body?.cancel();
      return { status: 'action-required', reason: 'access-restricted', httpStatus: response.status };
    }
    if (!type.startsWith('text/') && !/\/(?:[\w.+-]*\+)?json$/.test(type)) {
      await response.body?.cancel();
      return { status: 'unavailable', reason: 'unsupported-content' };
    }
    const body = await boundedBody(response, maxBytes);
    if (body === null) return response.ok
      ? { status: 'unavailable', reason: 'body-too-large' }
      : { status: 'action-required', reason: 'access-restricted', httpStatus: response.status };
    const html = type === 'text/html';
    const bodyMarkup = body.match(/<body\b[^>]*>([^]*?)<\/body\s*>/i)?.[1] ?? body;
    const text = html ? asText(bodyMarkup) : body.trim();
    const gate = detectHumanGate({ text });
    const detectedSignal = routeSignal(response.status, text);
    const signal = gate === 'captcha' ? 'bot-check' : gate && detectedSignal === 'location-block' ? null : detectedSignal;
    if (!response.ok || gate || signal || (html && actionPage(text || bodyMarkup))) {
      return { status: 'action-required', reason: response.ok ? 'page-requires-human' : 'access-restricted',
        ...(!response.ok && { httpStatus: response.status }), ...(signal && { signal }), ...(gate && { gate }) };
    }
    if (html && /<script\b/i.test(body) && (!text || /^(?:(?:please )?(?:enable|turn on) javascript|loading)[\s.!…]*$/i.test(text))) {
      return { status: 'needs-browser', reason: 'javascript-shell' };
    }
    if (!text) return { status: 'unavailable', reason: 'empty-content' };
    return { status: 'ok', value: text };
  };
}

export async function waterfall(request, { http = httpReader(), connector, browser, portalGuard } = {}) {
  const task = { ...request, url: webUrl(request.url).href };
  const attempts = [];
  if (portalGuard) {
    const preflight = portalGuard.check(task.url);
    if (!preflight.allowed) {
      attempts.push({ route: 'guard', status: preflight.status, reason: preflight.reason });
      return {
        status: preflight.status,
        reason: preflight.reason,
        host: preflight.host,
        ...(preflight.domain && { domain: preflight.domain }),
        ...(preflight.detail && { detail: preflight.detail }),
        ...(preflight.strikes !== undefined && { strikes: preflight.strikes }),
        ...(preflight.until !== undefined && { until: preflight.until }),
        action: preflight.action,
        route: 'guard',
        attempts
      };
    }
  }
  const browserRequested = ['render', 'interaction'].includes(task.requirement) || Boolean(task.pcRequirement || task.proxy || task.selector);
  let needsBrowser = browserRequested;
  const nonBrowser = task.pcRequirement || task.requirement === 'interaction'
    || task.proxy || task.selector
    ? []
    : [['http', http], ['connector', connector]];
  for (const [route, reader] of nonBrowser) {
    if (!reader) continue;
    let result;
    try {
      result = await reader(task);
    } catch {
      result = { status: 'unavailable', reason: 'reader-error' };
    }
    attempts.push({ route, status: result.status, reason: result.reason });
    if (result.status === 'action-required' || (result.status === 'ok' && !browserRequested)) {
      if (portalGuard) portalGuard.observe(task.url, result);
      return { ...result, ...budgetText(result.value, task.textLimit), route, attempts };
    }
    needsBrowser ||= result.status === 'needs-browser';
  }
  if (!needsBrowser) return { status: 'unavailable', reason: 'no-usable-reader', attempts };
  if (!browser) return { status: 'needs-browser', reason: 'browser-required', attempts };
  const result = await browser(task);
  attempts.push({ route: 'browser', status: result.status, reason: result.reason });
  if (portalGuard) portalGuard.observe(task.url, result);
  return { ...result, ...budgetText(result.value, task.textLimit), route: 'browser', attempts };
}
