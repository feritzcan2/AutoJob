import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'patchright-core';
import {installFormSemantics} from '../app/jev/form-semantics.mjs';
import {inspectApplicationForm} from '../app/jev/form.mjs';
import {selectAutocomplete} from '../app/jev/autocomplete.mjs';

const snapshot = await readFile(
  new URL('../vendor/jev-ultrafast/snapshot.js', import.meta.url),
  'utf8',
);
const reader = `(() => { (${installFormSemantics.toString()})(); return ${snapshot}; })()`;

// One Chrome per file: a launch takes seconds on slow runners, and a fresh
// context still isolates each test.
let chrome;
test.after(async () => (await chrome)?.close());
async function launch(t) {
  chrome ??= chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  const browser = await chrome;
  if (!browser) return null;
  const context = await browser.newContext();
  t.after(() => context.close());
  return context;
}

// Observe a page, then address the control whose label matches as an agent would.
async function observe(page, label) {
  const observed = await page.evaluate(reader);
  const control = observed.controls.find((c) => label.test(c.label));
  assert.ok(control, `a control labelled ${label}`);
  const slot = {
    page,
    history: [],
    controls: new Map([
      [
        'c1',
        {
          owner: 'o',
          kind: 'control',
          node: control.node,
          guard: observed.control_guards[control.node],
        },
      ],
    ]),
  };
  return {control, slot};
}
const field = async (page, label) =>
  (await inspectApplicationForm(page)).fields.find((f) => label.test(f.label));

// A search input (role textbox) whose own box shows the chosen value as an
// option-like pill; suggestions open in a positioned popup below it.

// An earlier submit marked the field invalid; the site clears that mark only
// on the next submit, so the chosen option alone proves the selection.
test('a choice on a field an earlier submit marked invalid is verified by its selected option', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  // The input stays empty after a choice; only the reopened list marks it
  // (aria-checked) as chosen.
  await page.setContent(`
    <form>
      <label for=code>Country phone code</label>
      <div style="position:relative">
        <input id=code type=text role=combobox aria-invalid=true aria-controls=codes aria-expanded=false>
        <div id=codes role=listbox hidden style="position:absolute;top:100%;left:0;background:#fff">
          <div role=option aria-checked=false>Deutschland (+49)</div>
          <div role=option aria-checked=false>Österreich (+43)</div>
        </div>
      </div>
      <label for=other>Other</label><input id=other>
    </form>
    <script>
      const input = document.getElementById('code'), list = document.getElementById('codes');
      const show = (open) => { list.hidden = !open; input.setAttribute('aria-expanded', String(open)); };
      input.addEventListener('mousedown', () => show(true));
      input.addEventListener('keydown', (e) => e.key === 'Escape' && show(false));
      for (const o of list.children)
        o.addEventListener('click', () => {
          for (const n of list.children) n.setAttribute('aria-checked', String(n === o));
          input.value = '';
          show(false);
        });
    </script>`);
  const {slot} = await observe(page, /phone code/);
  const result = await selectAutocomplete(
    slot,
    {controlId: 'c1', option: 'Deutschland (+49)'},
    'o',
    reader,
  );
  assert.equal(result.status, 'ready', result.message);
  assert.equal(result.selection.verified, true);
});

test('a field an earlier submit marked invalid stays unverified when no option is selected', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  // The input stays empty after a choice; only the reopened list marks it
  // (aria-checked) as chosen.
  await page.setContent(`
    <form>
      <label for=code>Country phone code</label>
      <div style="position:relative">
        <input id=code type=text role=combobox aria-invalid=true aria-controls=codes aria-expanded=false>
        <div id=codes role=listbox hidden style="position:absolute;top:100%;left:0;background:#fff">
          <div role=option aria-checked=false>Deutschland (+49)</div>
          <div role=option aria-checked=false>Österreich (+43)</div>
        </div>
      </div>
      <label for=other>Other</label><input id=other>
    </form>
    <script>
      const input = document.getElementById('code'), list = document.getElementById('codes');
      const show = (open) => { list.hidden = !open; input.setAttribute('aria-expanded', String(open)); };
      input.addEventListener('mousedown', () => show(true));
      input.addEventListener('keydown', (e) => e.key === 'Escape' && show(false));
      for (const o of list.children)
        o.addEventListener('click', () => {
          /* the site ignores the click */
          input.value = '';
          show(false);
        });
    </script>`);
  const {slot} = await observe(page, /phone code/);
  const result = await selectAutocomplete(
    slot,
    {controlId: 'c1', option: 'Deutschland (+49)'},
    'o',
    reader,
  );
  assert.equal(result.status, 'uncertain');
  assert.equal(result.selection.verified, false);
});
