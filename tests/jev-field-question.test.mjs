import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'patchright-core';
import {installFormSemantics} from '../app/jev/form-semantics.mjs';
import {captureFillFields, fillKnownFields, inspectApplicationForm} from '../app/jev/form.mjs';

const snapshot = await readFile(
  new URL('../vendor/jev-ultrafast/snapshot.js', import.meta.url),
  'utf8',
);
const reader = `(() => { (${installFormSemantics.toString()})(); return ${snapshot}; })()`;

async function open(t, html) {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return null;
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(html);
  return page;
}

// A dropdown component labelled through its host's id, with its placeholder
// drawn inside the component and the row's question beside it.
const select = (id, label) => `
  <div class=form-group>
    <div id=${id} style="display:block;position:relative;width:300px;border:1px solid">
      <div style="display:flex;height:30px;position:relative">
        <div class=select-placeholder>Please select</div>
        <div style="position:absolute;inset:0;opacity:0">
          <input role=combobox aria-autocomplete=list aria-expanded=false readonly style="width:0">
        </div>
      </div>
    </div>
    <label for=${id}>${label}</label>
  </div>`;

test('a labelled dropdown takes its question from beside the component, not its placeholder', async (t) => {
  const page = await open(
    t,
    `<form>
      ${select('title', 'Salutation *')}
      <h4>Skills</h4>
      <div class=row><div><p>Microsoft Azure</p></div>${select('skill0', 'Select skill level *')}</div>
      <div class=row><div><p>Node.js</p></div>${select('skill1', 'Select skill level *')}</div>
    </form>`,
  );
  if (!page) return t.skip('Chrome is not available');
  const observed = await page.evaluate(reader);
  const skills = observed.controls.filter((c) => /skill level/.test(c.label));
  assert.deepEqual(
    skills.map((c) => c.question),
    ['Microsoft Azure', 'Node.js'],
  );
  const fields = (await inspectApplicationForm(page)).fields;
  assert.deepEqual(
    fields.map((f) => [f.label, f.question ?? null, f.required]),
    [
      ['Salutation *', null, true],
      ['Select skill level *', 'Microsoft Azure', true],
      ['Select skill level *', 'Node.js', true],
    ],
  );
  assert.ok(!fields.some((f) => f.question === 'Please select'));
});

test('a text field that rejects the typed format reports what it kept', async (t) => {
  const page = await open(
    t,
    `<form>
      <label for=date>Earliest start date</label>
      <input id=date placeholder="Please select">
    </form>
    <script>
      // A date picker that accepts only its own format and clears anything else.
      date.addEventListener('blur', () => {
        if (!/^\\d\\d\\.\\d\\d\\.\\d{4}$/.test(date.value)) date.value = '';
      });
    </script>`,
  );
  if (!page) return t.skip('Chrome is not available');
  const fill = async (text) => {
    const slot = {page, observed: await page.evaluate(reader), history: [], fillFields: new Map()};
    const [field] = await captureFillFields(slot, 'owner');
    return fillKnownFields(slot, [{fieldId: field.fieldId, text}], 'owner', reader);
  };
  const rejected = await fill('05/02/2027');
  assert.equal(rejected.status, 'uncertain');
  assert.equal(rejected.results[0].value, '');
  assert.match(rejected.message, /format the page uses/);
  const accepted = await fill('05.02.2027');
  assert.equal(accepted.status, 'ready', accepted.message);
  assert.equal(accepted.results[0].value, undefined);
});
