import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'patchright-core';
import {renderedDocument} from '../app/jev/document.mjs';

async function open(t, html) {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return null;
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(html);
  return page;
}

test('a sticky bar after a list of other items is named as part of the whole page', async (t) => {
  const page = await open(
    t,
    `<main>
      <h1>Platform Engineer</h1>
      <p>About the role</p>
      <ul><li>Other role<br>Remote</li><li>Another role<br>Berlin</li></ul>
      <div style="position:sticky;bottom:0"><div>Not eligible</div>
        <div>You cannot apply from your location.</div></div>
      <div style="position:fixed;top:0"><span></span></div>
    </main>
    <footer>About us</footer>`,
  );
  if (!page) return t.skip('Chrome is not available');
  const lines = (await page.evaluate(renderedDocument)).text.split('\n');
  assert.deepEqual(lines.slice(lines.indexOf('Berlin') + 1), [
    'Pinned bar (fixed on screen; it belongs to the whole page):',
    'Not eligible',
    'You cannot apply from your location.',
    'End of pinned bar.',
    'About us',
  ]);
});

test('a page without pinned bars reads unchanged', async (t) => {
  const page = await open(t, '<main><h1>Role</h1><p>Short description</p></main>');
  if (!page) return t.skip('Chrome is not available');
  assert.equal((await page.evaluate(renderedDocument)).text, 'Role\nShort description');
});
