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

async function launch(t) {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return null;
  t.after(() => browser.close());
  return browser;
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
const pills = (chosen, popup = '') => `
  <form>
    <label for=code>Country phone code</label>
    <div style="position:relative;border:1px solid">
      <ul role=listbox style="margin:0;padding:0;list-style:none">${chosen
        .map(
          (c) =>
            `<li role=presentation><div role=option tabindex=-1 aria-label="${c}, press delete to clear value">${c}</div></li>`,
        )
        .join('')}</ul>
      <input id=code type=text role=textbox placeholder=Search>
      ${popup}
    </div>
    <label for=other>Other</label><input id=other>
  </form>`;

test('a chosen pill in the field box is a selected value, never a suggestion', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  await page.setContent(pills(['Deutschland (+49)']));
  let {control} = await observe(page, /phone code/);
  assert.deepEqual(control.selectedLabels, ['Deutschland (+49)']);
  assert.deepEqual(control.suggestions, []);
  assert.equal((await field(page, /phone code/)).filled, true);

  // No pill: the empty search input is not filled.
  await page.setContent(pills([]));
  await page.evaluate(reader);
  assert.equal((await field(page, /phone code/)).filled, false);

  // An open popup in the same box lists suggestions, not chosen values.
  await page.setContent(
    pills(
      [],
      `<ul role=listbox style="position:absolute;top:100%;left:0;margin:0"><li role=option>Deutschland (+49)</li><li role=option>Österreich (+43)</li></ul>`,
    ),
  );
  ({control} = await observe(page, /phone code/));
  assert.deepEqual(control.selectedLabels, []);
  assert.deepEqual(control.suggestions, ['Deutschland (+49)', 'Österreich (+43)']);
  // A list in normal flow below the input, while the field is not marked closed.
  await page.setContent(`
    <form><label for=city>City</label><div>
      <input id=city type=text>
      <ul role=listbox><li role=option>Berlin</li><li role=option>Bern</li></ul>
    </div><label for=other>Other</label><input id=other></form>`);
  ({control} = await observe(page, /City/));
  assert.deepEqual(control.selectedLabels, []);
  assert.deepEqual(control.suggestions, ['Berlin', 'Bern']);
});

test('a dropdown is filled by its chosen value, not by a placeholder caption', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  const dropdown = (inner, store = '') => `
    <form>
      <div><span id=l>Country</span>
        <div role=combobox aria-haspopup=listbox aria-expanded=false aria-labelledby=l tabindex=0>${inner}</div>
        ${store}
      </div>
      <label for=other>Other</label><input id=other>
    </form>`;
  const filled = async (html) => {
    await page.setContent(html);
    await page.evaluate(reader);
    return (await field(page, /Country/)).filled;
  };
  // A placeholder element, a placeholder attribute, or an empty hidden store.
  assert.equal(
    await filled(dropdown('<span class=select-placeholder>Wert auswählen</span>')),
    false,
  );
  assert.equal(
    await filled(
      dropdown('Select...').replace('role=combobox', 'role=combobox aria-placeholder="Select..."'),
    ),
    false,
  );
  assert.equal(
    await filled(dropdown('Wert auswählen', '<input type=hidden name=country value="">')),
    false,
  );
  assert.equal(
    await filled(
      dropdown(
        'Wert auswählen',
        '<select name=country hidden><option value="">Wert auswählen</option><option value=de>Germany</option></select>',
      ),
    ),
    false,
  );
  // A real choice: confirmed by its store, or shown without any store.
  assert.equal(
    await filled(dropdown('Germany', '<input type=hidden name=country value=de>')),
    true,
  );
  assert.equal(await filled(dropdown('Germany')), true);
});

test('a choice the field does not show is verified by reopening its list', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  // The input stays empty after a choice; only the reopened list marks it
  // (aria-checked) as chosen.
  await page.setContent(`
    <form>
      <label for=code>Country phone code</label>
      <div style="position:relative">
        <input id=code type=text role=combobox aria-controls=codes aria-expanded=false>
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

// The input sits in one shadow root and its listbox in another; the page
// announces the suggestions in a live region before it renders them.
const postal = (render) => `
  <form>
    <span id=name>Postal code</span>
    <div id=field></div><div id=popup></div>
    <div aria-live=polite id=status style="position:absolute;left:-9999px"></div>
    <label for=other>Other</label><input id=other>
  </form>
  <script>
    const field = document.getElementById('field').attachShadow({mode: 'open'});
    field.innerHTML = '<input type=text role=combobox aria-label="Postal code" aria-autocomplete=list aria-controls=codes aria-expanded=false>';
    const popup = document.getElementById('popup').attachShadow({mode: '${render === 'closed' ? 'closed' : 'open'}'});
    popup.innerHTML = '<ul id=codes role=listbox hidden></ul>';
    const input = field.querySelector('input'), list = popup.querySelector('ul');
    let timer;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      list.hidden = true;
      list.innerHTML = '';
      if (!input.value) return;
      input.setAttribute('aria-expanded', 'true');
      document.getElementById('status').textContent = '11 suggestions available';
      timer = setTimeout(() => {
        for (let i = 0; i < 11; i++) {
          const o = document.createElement('li');
          o.setAttribute('role', 'option');
          o.textContent = '1011' + i;
          o.addEventListener('click', () => {
            input.value = o.textContent;
            list.hidden = true;
            input.setAttribute('aria-expanded', 'false');
          });
          list.append(o);
        }
        list.hidden = false;
      }, ${render === 'closed' ? 0 : 3200});
    });
  </script>`;

test('suggestions announced before they render, across shadow roots, are found', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  await page.setContent(postal('late'));
  const {slot} = await observe(page, /Postal code/);
  const result = await selectAutocomplete(
    slot,
    {controlId: 'c1', text: '1011', option: '10113'},
    'o',
    reader,
  );
  assert.equal(result.status, 'ready', result.message);
  assert.equal(result.selection.actual, '10113');
});

test('announced suggestions that cannot be read are reported honestly, keeping the query', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  await page.setContent(postal('closed'));
  const {slot} = await observe(page, /Postal code/);
  const result = await selectAutocomplete(
    slot,
    {controlId: 'c1', text: '1011', option: '10113'},
    'o',
    reader,
  );
  assert.equal(result.status, 'needs_selection');
  assert.match(result.message, /announces suggestions \("11 suggestions available"\)/);
  assert.doesNotMatch(result.message, /scrolling/);
  assert.equal(result.query, undefined);
  assert.equal(
    await page.evaluate(
      () => document.getElementById('field').shadowRoot.querySelector('input').value,
    ),
    '1011',
  );
  // An empty query is never answered with advice to clear it.
  await page.evaluate(() => {
    const input = document.getElementById('field').shadowRoot.querySelector('input');
    input.value = '';
    input.setAttribute('aria-expanded', 'false');
    document.getElementById('status').textContent = '';
    input.blur();
  });
  const again = await observe(page, /Postal code/);
  const list = await selectAutocomplete(again.slot, {controlId: 'c1'}, 'o', reader);
  assert.equal(list.status, 'ready');
  assert.doesNotMatch(list.message, /text=""/);
});

// A search box (enterkeyhint=search) inside a form lists its results only
// after Enter; choosing one adds a pill. Enter never submits the form.
test('a search box is searched with Enter and its option chosen', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  await page.setContent(`
    <form id=f onsubmit="window.submitted = true; return false">
      <label for=skills>Type to add skills</label>
      <div style="position:relative">
        <div id=chosen></div>
        <input id=skills enterkeyhint=search placeholder=Search autocomplete=off>
        <div id=popup></div>
      </div>
      <button type=submit>Submit application</button>
    </form>
    <script>
      const input = document.getElementById('skills'), popup = document.getElementById('popup');
      input.addEventListener('blur', () => setTimeout(() => (input.value = ''), 50));
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || !input.value) return;
        popup.innerHTML = '<ul role=listbox style="position:absolute;top:100%;left:0;margin:0;background:#fff">' +
          ['C Sharp (programming language)', 'C (programming language)']
            .map((o) => '<li role=option tabindex=-1>' + o + '</li>').join('') + '</ul>';
        for (const li of popup.querySelectorAll('li'))
          li.addEventListener('click', () => {
            document.getElementById('chosen').innerHTML =
              '<ul role=listbox style="margin:0;padding:0;list-style:none"><li role=presentation><div role=option>' + li.textContent + '</div></li></ul>';
            popup.innerHTML = '';
          });
      });
    </script>`);
  const {control, slot} = await observe(page, /add skills/);
  assert.equal(control.search, true);
  const result = await selectAutocomplete(
    slot,
    {controlId: 'c1', text: 'C#', option: 'C Sharp (programming language)'},
    'o',
    reader,
  );
  assert.equal(result.status, 'ready', result.message);
  assert.equal(await page.evaluate(() => window.submitted ?? false), false);
  assert.equal(
    await page.evaluate(() => document.getElementById('chosen').textContent),
    'C Sharp (programming language)',
  );
});

// A select combobox that links its list only while open: a read-only input on
// a transparent layer over a box showing a placeholder, the list appended on click.
test('a closed select combobox without a linked list is still a form field', async (t) => {
  const browser = await launch(t);
  if (!browser) return t.skip('Chrome is not available');
  const page = await browser.newPage();
  await page.setContent(`
    <form>
      <label for=title>Salutation *</label>
      <div id=title style="position:relative;border:1px solid;width:300px">
        <div class=value-container style="display:flex;height:30px;position:relative">
          <div class=select-placeholder>Please select</div>
          <div style="position:absolute;inset:0;opacity:0">
            <input role=combobox aria-autocomplete=list aria-expanded=false readonly style="width:0">
          </div>
        </div>
      </div>
      <label for=other>Other</label><input id=other>
    </form>
    <script>
      const input = document.querySelector('#title input');
      document.getElementById('title').addEventListener('mousedown', (event) => {
        if (event.target.closest('[role=option]')) return;
        event.preventDefault();
        input.focus();
        if (document.getElementById('panel')) return;
        input.setAttribute('aria-expanded', 'true');
        input.setAttribute('aria-controls', 'panel');
        const panel = document.createElement('div');
        panel.id = 'panel';
        panel.innerHTML = '<div role=listbox><div role=option>Mr.</div><div role=option>Ms.</div></div>';
        panel.addEventListener('click', (e) => {
          const option = e.target.closest('[role=option]');
          document.querySelector('#title .select-placeholder').textContent = option.textContent;
          document.querySelector('#title .select-placeholder').className = 'select-value';
          input.setAttribute('aria-expanded', 'false');
          input.removeAttribute('aria-controls');
          panel.remove();
        });
        document.getElementById('title').append(panel);
      });
    </script>`);
  await page.evaluate(reader);
  const salutation = await field(page, /Salutation/);
  assert.ok(salutation, 'the Salutation combobox is listed');
  assert.equal(salutation.filled, false);
  assert.equal(salutation.required, true);
  const {slot} = await observe(page, /Salutation/);
  const result = await selectAutocomplete(slot, {controlId: 'c1', option: 'Ms.'}, 'o', reader);
  assert.equal(result.status, 'ready', result.message);
  await page.evaluate(reader);
  assert.equal((await field(page, /Salutation/)).filled, true);
});
