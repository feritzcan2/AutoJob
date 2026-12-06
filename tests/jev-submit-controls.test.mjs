import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'patchright-core';
import {installFormSemantics} from '../app/jev/form-semantics.mjs';
import {inspectApplicationForm} from '../app/jev/form.mjs';

const snapshot = await readFile(
  new URL('../vendor/jev-ultrafast/snapshot.js', import.meta.url),
  'utf8',
);
const reader = `(() => { (${installFormSemantics.toString()})(); return ${snapshot}; })()`;

test('a button leading to the review step is not a submit; one that also sends is', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<form>
    <label>Email * <input type=email required></label>
    <button type=button>Bewerbung überprüfen</button>
    <button type=button>Review application</button>
    <button type=button>Continue to apply</button>
    <button type=button>Bewerbung prüfen und absenden</button>
    <button type=submit>Apply now</button>
  </form>`);
  await page.evaluate(reader);
  const labels = (await inspectApplicationForm(page)).submitControls.map((c) => c.label);
  assert.deepEqual(labels, ['Bewerbung prüfen und absenden', 'Apply now']);
});

test('an Apply button outside a form that has its own submit only opens that form', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<header><button type=button aria-label=Apply>Apply</button></header>
    <form><label>Email * <input type=email required></label>
      <button type=submit>Submit application</button></form>`);
  await page.evaluate(reader);
  const labels = (await inspectApplicationForm(page)).submitControls.map((c) => c.label);
  assert.deepEqual(labels, ['Submit application']);
  // Without a form of its own, an "Apply" button stays the submit.
  await page.setContent(`<div><label>Email * <input type=email required></label>
    <button type=button>Apply</button></div>`);
  await page.evaluate(reader);
  assert.deepEqual(
    (await inspectApplicationForm(page)).submitControls.map((c) => c.label),
    ['Apply'],
  );
});
