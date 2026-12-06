import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'patchright-core';
import {installFormSemantics} from '../app/jev/form-semantics.mjs';

const snapshot = await readFile(
  new URL('../vendor/jev-ultrafast/snapshot.js', import.meta.url),
  'utf8',
);
const reader = `(() => { (${installFormSemantics.toString()})(); return ${snapshot}; })()`;

// A consent checkbox drawn by its label, whose terms link starts two pixels
// right of the label's centre: a pointer a few pixels off would open the link.
test('a label click point keeps clear of a link inside the label', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<form style="margin:0"><input type=checkbox id=x style="position:absolute;opacity:0;width:1px;height:1px">
    <label for=x style="display:inline-block;width:200px;margin:0;padding:0;line-height:20px;white-space:nowrap"><span style="display:inline-block;width:102px">I accept the</span><a href="/terms" style="display:inline-block;width:98px">terms</a></label></form>`);
  const observed = await page.evaluate(reader);
  const control = observed.controls.find((c) => c.role === 'checkbox');
  const clear = await page.evaluate((node) => {
    const point = window.__jevFast.clickPoint(window.__jevFast.nodes.get(node));
    return [-4, 0, 4].every(
      (dx) => !document.elementFromPoint(point.x + dx, point.y)?.closest('a'),
    );
  }, control.node);
  assert.equal(clear, true);
});

test('a visually hidden 1px checkbox is clicked on the box its aria-labelledby element draws', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(
    `<style>.sr{position:absolute;width:1px;height:1px;clip:rect(0 0 0 0);margin:8px}</style>
    <div style="position:relative;margin:40px">
      <input class=sr type=checkbox required aria-labelledby=consent-name>
      <div id=consent-name style="display:flex;gap:8px;cursor:pointer"
        onclick="this.previousElementSibling.click()">
        <span aria-hidden=true style="display:inline-block;width:16px;height:16px;border:1px solid"></span>
        <div>I agree to the <a href="#privacy" onclick="event.stopPropagation()">Privacy Notice</a></div>
      </div>
    </div>`,
  );
  const observed = await page.evaluate(reader);
  const control = observed.controls.find((c) => c.role === 'checkbox');
  assert.equal(control?.required, true);
  const point = await page.evaluate(
    (node) => window.__jevFast.clickPoint(window.__jevFast.nodes.get(node)),
    control.node,
  );
  assert.ok(point, 'a click point is found on the drawn box');
  await page.mouse.click(point.x, point.y);
  assert.equal(await page.evaluate(() => document.querySelector('input').checked), true);
});
