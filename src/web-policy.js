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
