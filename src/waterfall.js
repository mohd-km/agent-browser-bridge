export function webUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Expected an HTTP(S) URL without embedded credentials');
  }
  return url;
}

export function accessBlocked(status) {
  return [401, 403, 407, 429, 451].includes(status);
}

export function actionPage(text) {
  return /verify (?:that )?you are human|checking your browser|attention required|access denied|enable javascript and cookies to continue|captcha/i.test(text);
}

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
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    for (let redirects = 0; redirects <= 4; redirects++) {
      response = await fetcher(url, { signal, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location || redirects === 4) return { status: 'unavailable', reason: 'redirect-limit' };
      const target = webUrl(new URL(location, url));
      if (target.origin !== origin) return { status: 'action-required', reason: 'cross-origin-redirect' };
      url = target.href;
    }

    if (!response.ok) {
      await response.body?.cancel();
      return accessBlocked(response.status)
        ? { status: 'action-required', reason: 'access-restricted', httpStatus: response.status }
        : { status: 'unavailable', reason: 'http-status', httpStatus: response.status };
    }
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || '';
    if (!type.startsWith('text/') && !/\/(?:[\w.+-]*\+)?json$/.test(type)) {
      await response.body?.cancel();
      return { status: 'unavailable', reason: 'unsupported-content' };
    }
    const body = await boundedBody(response, maxBytes);
    if (body === null) return { status: 'unavailable', reason: 'body-too-large' };
    const html = type === 'text/html';
    const bodyMarkup = body.match(/<body\b[^>]*>([^]*?)<\/body\s*>/i)?.[1] ?? body;
    const text = html ? asText(bodyMarkup) : body.trim();
    if (html && actionPage(text || bodyMarkup)) {
      return { status: 'action-required', reason: 'page-requires-human' };
    }
    if (html && /<script\b/i.test(body) && (!text || /^(?:(?:please )?(?:enable|turn on) javascript|loading)[\s.!…]*$/i.test(text))) {
      return { status: 'needs-browser', reason: 'javascript-shell' };
    }
    if (!text) return { status: 'unavailable', reason: 'empty-content' };
    return { status: 'ok', value: text };
  };
}

export async function waterfall(request, { http = httpReader(), connector, browser } = {}) {
  const task = { ...request, url: webUrl(request.url).href };
  const attempts = [];
  const browserRequested = ['render', 'interaction'].includes(task.requirement) || Boolean(task.pcRequirement);
  let needsBrowser = browserRequested;
  const nonBrowser = task.pcRequirement || task.requirement === 'interaction'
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
      return { ...result, route, attempts };
    }
    needsBrowser ||= result.status === 'needs-browser';
  }
  if (!needsBrowser) return { status: 'unavailable', reason: 'no-usable-reader', attempts };
  if (!browser) return { status: 'needs-browser', reason: 'browser-required', attempts };
  const result = await browser(task);
  attempts.push({ route: 'browser', status: result.status, reason: result.reason });
  return { ...result, route: 'browser', attempts };
}
