import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'patchright-core';
import {uploadDetails, associatedFileInput} from '../app/jev/upload.mjs';

// A dialog shown from a shadow root whose host has no height of its own.
const dialog = (hostStyle, buttonStyle = '') => `
  <div id=host style="position:absolute;top:0;left:0;width:100%;height:0;${hostStyle}"></div>
  <script>
    document.getElementById('host').attachShadow({mode: 'open'}).innerHTML = \`
      <div role=dialog style="position:fixed;top:40px;left:40px;width:400px;height:300px">
        <p>Cover letter</p>
        <label for=letter role=button style="display:inline-block;padding:8px;${buttonStyle}">Upload cover letter</label>
        <input id=letter type=file class=hidden style="display:none">
      </div>\`;
  </script>`;

test('a file input in a dialog of a zero-height shadow host is detected', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  const details = async () => {
    const [input] = await page.locator('input[type=file]').all();
    return (await input.elementHandle()).evaluate(uploadDetails);
  };
  await page.setContent(dialog(''));
  assert.deepEqual(await details(), {
    label: 'Upload cover letter',
    accept: '',
    multiple: false,
  });
  // A hidden host, or an input whose own UI is hidden, still has no usable upload.
  await page.setContent(dialog('display:none'));
  assert.equal(await details(), null);
  await page.setContent(dialog('', 'display:none'));
  assert.equal(await details(), null);
});

test('a file input under a display:contents shadow host is detected', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(dialog('display:contents'));
  const [input] = await page.locator('input[type=file]').all();
  assert.equal(
    (await (await input.elementHandle()).evaluate(uploadDetails))?.label,
    'Upload cover letter',
  );
});

// The upload button's own file input takes the file directly, also when it
// is hidden or in a shadow root; a button between two file fields has none.
test('an upload button resolves its own file input', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  const resolve = async (html) => {
    await page.setContent(html);
    return page.evaluate(
      ([fn]) => {
        const button =
          document.getElementById('b') ??
          document.querySelector('#host').shadowRoot.getElementById('b');
        window.__jevFast = {nodes: new Map([[1, button]])};
        const input = new Function(`return (${fn})`)()(1);
        return input?.id ?? null;
      },
      [associatedFileInput.toString()],
    );
  };
  assert.equal(
    await resolve(
      `<form><div><div><p>Anschreiben</p><button id=b type=button>Dateien auswählen</button></div><input id=f type=file style="display:none"></div><input name=n></form>`,
    ),
    'f',
  );
  assert.equal(await resolve(`<label id=b>Upload<input id=f type=file hidden></label>`), 'f');
  assert.equal(
    await resolve(
      `<div id=host></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<div><button id=b>Upload</button><input id=f type=file hidden></div>'</script>`,
    ),
    'f',
  );
  assert.equal(
    await resolve(
      `<form><button id=b type=button>Upload</button><input id=f1 type=file hidden><input id=f2 type=file hidden></form>`,
    ),
    null,
  );
});

// A drop zone drawn by its own box with the file input laid over it fully
// transparent: the input takes the click and is the upload.
test('a transparent file input laid over its drop zone is detected', async (t) => {
  const browser = await chromium.launch({channel: 'chrome', headless: true}).catch(() => null);
  if (!browser) return t.skip('Chrome is not available');
  t.after(() => browser.close());
  const page = await browser.newPage();
  const zone = (zoneStyle) => `<form><div><span>CV *</span>
    <div style="position:relative;width:200px;height:160px;border:1px dashed #999;${zoneStyle}">
      <p>Select file(s) or drag into this field</p>
      <input type=file name="files[]" accept="application/pdf"
        style="position:absolute;inset:0;width:100%;height:100%;opacity:0">
    </div></div></form>`;
  const details = async () => {
    const [input] = await page.locator('input[type=file]').all();
    return (await input.elementHandle()).evaluate(uploadDetails);
  };
  await page.setContent(zone(''));
  assert.equal((await details())?.accept, 'application/pdf');
  await page.setContent(zone('display:none'));
  assert.equal(await details(), null);
});
