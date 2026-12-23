import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('each connected tool has a demo and a public source link', () => {
  const page = readFileSync(new URL('./showcase/index.html', import.meta.url), 'utf8');
  const section = page.split('<section id="surfaces"')[1].split('</section>')[0];
  const cards = section.match(/class="tool-actions">[\s\S]*?<\/div>/g);
  for (const card of cards) {
    assert.match(card, /https:\/\/\w+\.mohammed-km\.in">View<\/a>/);
    assert.match(card, /https:\/\/github\.com\/mohd-km[/?][^"]+">GitHub<\/a>/);
  }
  assert.equal(cards.length, 6);
});
