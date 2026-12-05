function selector(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw new Error('Invalid selector');
  return value;
}

function text(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid text');
  return value;
}

function list(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 50) throw new Error('Invalid macro items');
  return input;
}

export async function fillForm(page, fields) {
  const validated = list(fields).map(field => {
    if (!['text', 'select', 'checkbox'].includes(field.type)) throw new Error('Invalid field type');
    if (field.type === 'checkbox' && typeof field.value !== 'boolean') throw new Error('Expected checkbox state');
    return { type: field.type, selector: selector(field.selector),
      value: field.type === 'checkbox' ? field.value : text(field.value) };
  });
  for (const field of validated) await page.fillField(field);
  return { filled: validated.length };
}

export async function extractStructured(page, fields) {
  const validated = list(fields).map(field => {
    if (typeof field.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(field.name)) throw new Error('Invalid result name');
    return [field.name, selector(field.selector)];
  });
  if (new Set(validated.map(([name]) => name)).size !== validated.length) throw new Error('Duplicate result name');
  const result = await Promise.all(validated.map(async ([name, query]) => {
    const value = await page.readText(query);
    return [name, typeof value === 'string' ? value.trim().slice(0, 4096) : null];
  }));
  return Object.fromEntries(result);
}

export async function waitAndVerify(page, checks, { timeoutMs = 3000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid verification timeout');
  const validated = list(checks).map(check => ({ selector: selector(check.selector),
    ...(check.text !== undefined && { text: text(check.text) }) }));
  return { verified: (await page.waitForChecks(validated, timeoutMs)) === true };
}
