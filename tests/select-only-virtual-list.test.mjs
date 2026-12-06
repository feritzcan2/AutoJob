import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'patchright-core';
import {installFormSemantics} from '../app/jev/form-semantics.mjs';
import {selectAutocomplete} from '../app/jev/autocomplete.mjs';

const snapshot = await readFile(
  new URL('../vendor/jev-ultrafast/snapshot.js', import.meta.url),
  'utf8',
);
const reader = `(() => { (${installFormSemantics.toString()})(); return ${snapshot}; })()`;

// A select-only dropdown button named with its caption, whose empty list stays
// rendered while closed and which renders only the options in view. Letters
// typed on the open button move the list to the first option they start.
const page = `
<label>Phone</label>
<button type=button role=combobox aria-haspopup=listbox aria-controls=menu aria-expanded=false
  aria-label="Calling code: Dland" id=code><span id=caption>Dland</span></button>
<div id=menu role=listbox style="position:absolute;top:60px;left:10px;width:200px">
  <div id=scroller style="height:140px;overflow-y:auto;display:none"><ul id=items style="position:relative;margin:0;padding:0"></ul></div>
</div>
<script>
  const names = [];
  for (const l of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for (const k of 'abcdefgh') names.push(l + k + 'land');
  names.push('United Arab Emirates', 'United Kingdom', 'United States');
  names.sort();
  const button = document.getElementById('code'), scroller = document.getElementById('scroller'),
    items = document.getElementById('items'), row = 28;
  items.style.height = names.length * row + 'px';
  const render = () => {
    const first = Math.floor(scroller.scrollTop / row);
    const rows = new Map([...items.children].map((li) => [li.textContent, li]));
    items.replaceChildren(...names.slice(first, first + 6).map((name, i) => {
      if (rows.has(name)) return rows.get(name);
      const li = document.createElement('li');
      li.role = 'option';
      li.setAttribute('aria-selected', String(name === document.getElementById('caption').textContent));
      li.textContent = name;
      li.style.cssText = 'position:absolute;list-style:none;height:28px;top:' + (first + i) * row + 'px';
      li.onclick = () => {
        document.getElementById('caption').textContent = name;
        button.setAttribute('aria-label', 'Calling code: ' + name);
        close();
      };
      return li;
    }));
  };
  const close = () => {
    button.setAttribute('aria-expanded', 'false');
    scroller.style.display = 'none';
    items.replaceChildren();
  };
  button.onclick = () => {
    if (button.getAttribute('aria-expanded') === 'true') return close();
    button.setAttribute('aria-expanded', 'true');
    scroller.style.display = 'block';
    render();
  };
  scroller.onscroll = render;
  let typed = '', timer;
  button.onkeydown = (event) => {
    if (button.getAttribute('aria-expanded') !== 'true' || event.key.length !== 1) return;
    clearTimeout(timer);
    timer = setTimeout(() => (typed = ''), 600);
    typed += event.key.toLowerCase();
    const index = names.findIndex((n) => n.toLowerCase().startsWith(typed));
    if (index >= 0) scroller.scrollTop = index * row;
    render();
  };
</script>`;

async function open(t) {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return null;
  t.after(() => browser.close());
  const tab = await browser.newPage({viewport: {width: 800, height: 600}});
  await tab.setContent(page);
  return tab;
}

async function choose(tab, option, text) {
  const observed = await tab.evaluate(reader);
  const control = observed.controls.find((c) => /Calling code/.test(c.label));
  const slot = {
    page: tab,
    history: [],
    owner: 'o',
    controls: new Map([
      [
        'code',
        {
          node: control.node,
          kind: 'control',
          guard: observed.control_guards[control.node],
          owner: 'o',
        },
      ],
    ]),
  };
  return selectAutocomplete(
    slot,
    {controlId: 'code', option, ...(text === undefined ? {} : {text})},
    'o',
    reader,
  );
}

test('a select-only list that stays rendered while closed is opened and lists its options', async (t) => {
  const tab = await open(t);
  if (!tab) return t.skip('Chrome is not available');
  const observed = await tab.evaluate(reader);
  const control = observed.controls.find((c) => /Calling code/.test(c.label));
  const listed = await selectAutocomplete(
    {
      page: tab,
      history: [],
      owner: 'o',
      controls: new Map([
        [
          'code',
          {
            node: control.node,
            kind: 'control',
            guard: observed.control_guards[control.node],
            owner: 'o',
          },
        ],
      ]),
    },
    {controlId: 'code'},
    'o',
    reader,
  );
  assert.equal(listed.expanded, true);
  assert.ok(listed.suggestions.includes('Aaland'), JSON.stringify(listed).slice(0, 300));
});

test('a virtualized select-only list picks a far option by type-ahead and verifies the renamed button', async (t) => {
  for (const [option, text] of [
    ['Zhland', 'Zhland'],
    ['United States', undefined],
    ['Bcland', 'Bcland'],
  ]) {
    const tab = await open(t);
    if (!tab) return t.skip('Chrome is not available');
    const result = await choose(tab, option, text);
    assert.equal(result.status, 'ready', `${option}: ${JSON.stringify(result).slice(0, 300)}`);
    assert.equal(result.selection.verified, true);
    assert.equal(await tab.getAttribute('#code', 'aria-label'), 'Calling code: ' + option);
  }
});
