import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'patchright-core';
import {installFormSemantics} from '../app/jev/form-semantics.mjs';
import {captureFillFields, fillKnownFields} from '../app/jev/form.mjs';
import {captureClickTargets} from '../app/jev/click.mjs';

// A rich-text form: an editing host, a click-to-edit cell that turns into an
// editor in place, and a status line in the same form that keeps changing.
const form = `<form>
  <p id=status>Saved 0</p>
  <label id=name-label>What is your name?</label>
  <div role=textbox contenteditable=true aria-labelledby=name-label id=name></div>
  <label id=city-label>Which city do you live in?</label>
  <div role=textbox aria-labelledby=city-label id=city tabindex=0 style="min-height: 20px"></div>
</form>
<script>
  let n = 0;
  setInterval(() => (document.getElementById('status').textContent = 'Saved ' + ++n), 20);
  const city = document.getElementById('city');
  city.addEventListener('click', () => {
    city.contentEditable = 'true';
    city.focus();
  });
</script>`;

async function setup(t) {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return null;
  t.after(() => browser.close());
  const snapshot = await readFile(
    new URL('../vendor/jev-ultrafast/snapshot.js', import.meta.url),
    'utf8',
  );
  const reader = `(() => { (${installFormSemantics.toString()})(); return ${snapshot}; })()`;
  const open = async (html) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setContent(html);
    const slot = {page, observed: await page.evaluate(reader), history: [], fillFields: new Map()};
    const fields = await captureFillFields(slot, 'owner');
    const targets = captureClickTargets(slot, 'owner');
    return {slot, fields, targets};
  };
  return {reader, open};
}

test('text boxes without an input element are fill fields, and typing ignores unrelated changes', async (t) => {
  const env = await setup(t);
  if (!env) return t.skip('Chrome is not available');
  const {slot, fields} = await env.open(form);
  const name = fields.find((f) => /name/.test(f.label)),
    city = fields.find((f) => /city/.test(f.label));
  assert.equal(name?.type, 'richtext');
  assert.equal(city?.type, 'richtext');
  const result = await fillKnownFields(
    slot,
    [
      {fieldId: name.fieldId, text: 'Ada Lovelace'},
      {fieldId: city.fieldId, text: 'London'},
    ],
    'owner',
    env.reader,
  );
  assert.equal(result.status, 'ready', result.message);
  assert.deepEqual(
    result.results.map((r) => r.status),
    ['filled', 'filled'],
  );
  assert.equal(await slot.page.locator('#name').innerText(), 'Ada Lovelace');
  assert.equal(await slot.page.locator('#city').innerText(), 'London');
});

test('a click target of a text box types into that text box', async (t) => {
  const env = await setup(t);
  if (!env) return t.skip('Chrome is not available');
  const {slot, fields, targets} = await env.open(form);
  const city = fields.find((f) => /city/.test(f.label));
  const node = slot.fillFields.get(city.fieldId).action.node;
  const target = targets.find((x) => slot.clickTargets.get(x.targetId).action.node === node);
  assert.ok(target, 'the text box is also a click target');
  const result = await fillKnownFields(
    slot,
    [{fieldId: target.targetId, text: 'Paris'}],
    'owner',
    env.reader,
  );
  assert.equal(result.status, 'ready', result.message);
  assert.equal(await slot.page.locator('#city').innerText(), 'Paris');
});

test('a click target that is no text box is refused without typing', async (t) => {
  const env = await setup(t);
  if (!env) return t.skip('Chrome is not available');
  const {slot, targets} = await env.open(
    `${form}<button type=button onclick="document.title='clicked'">Next</button>`,
  );
  const next = targets.find((x) => /Next/.test(x.label));
  const result = await fillKnownFields(
    slot,
    [{fieldId: next.targetId, text: 'x'}],
    'owner',
    env.reader,
  );
  assert.equal(result.status, 'invalid_target');
  assert.match(result.message, /click target/);
  assert.notEqual(await slot.page.title(), 'clicked');
});

test('a text box that changed since the observation is refused', async (t) => {
  const env = await setup(t);
  if (!env) return t.skip('Chrome is not available');
  const cases = {
    'its question': () => (document.getElementById('name-label').textContent = 'Your salary?'),
    'its own text': () => (document.getElementById('name').textContent = 'typed by someone'),
    disabled: () => document.getElementById('name').setAttribute('aria-disabled', 'true'),
    'made read-only': () => document.getElementById('name').setAttribute('aria-readonly', 'true'),
  };
  for (const [change, mutate] of Object.entries(cases)) {
    const {slot, fields} = await env.open(form);
    const name = fields.find((f) => /name/.test(f.label));
    await slot.page.evaluate(mutate);
    const result = await fillKnownFields(
      slot,
      [{fieldId: name.fieldId, text: 'Ada Lovelace'}],
      'owner',
      env.reader,
    );
    assert.equal(result.status, 'stale', change);
    assert.equal(result.results[0].status, 'stale', change);
    assert.notEqual(await slot.page.locator('#name').innerText(), 'Ada Lovelace', change);
  }
});
