import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {WorkspaceDatabase} from '../app/workspaces/database.mjs';
import {AutomationStore} from '../app/automation/store.mjs';
const require = createRequire(import.meta.url),
  {_electron: electron} = createRequire(require.resolve('@playwright/mcp/package.json'))(
    'playwright',
  );
const data = await mkdtemp(path.join(os.tmpdir(), 'record-grouping-')),
  screenshot = process.argv[2],
  core = new WorkspaceDatabase(path.join(data, 'jobloop.sqlite')),
  db = new AutomationStore(core),
  a = db.create('job-search', {title: 'Company grouping check'}),
  run = db.begin(a.id, 'interview');
// Synthetic listings: two spellings of one company, listings on applicant
// systems, a listing without a company and more than a page of one company.
const listings = [
  ['Backend Engineer', 'Acme', 80, 'https://jobs.lever.co/acme/1'],
  ['Frontend Engineer', ' ACME  ', 60, 'https://boards.greenhouse.io/acme/jobs/2'],
  ['Data Engineer', 'Beta', 90, 'https://www.example.test/jobs/3'],
  ['Unnamed employer role', '', 50, 'https://www.example.test/jobs/4'],
  ...Array.from({length: 9}, (_, i) => [
    'Acme role ' + i,
    'Acme',
    10 + i,
    'https://www.example.test/acme/' + i,
  ]),
];
const ids = {};
for (const [title, company, score, url] of listings) {
  db.observe(a.id, run.id, url, 'Observed ' + title);
  ids[title] = db.record(a.id, run.id, {
    key: url,
    url,
    title,
    summary: 'Observed',
    cells: [
      {key: 'company', value: company},
      {key: 'location', value: 'Berlin'},
      {key: 'score', value: String(score)},
    ],
  }).id;
}
db.finish(a.id, run.id, 'completed', 'Found');
db.put({...db.get(a.id), status: 'paused'});
core.close();
const title = Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));
const env = {...process.env, JOBLOOP_DATA_DIR: data, JOBLOOP_DIAGNOSTICS: 'off'};
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({
  executablePath: require('electron'),
  args: [process.cwd()],
  env,
});
try {
  const page = await app.firstWindow();
  await page.setViewportSize({width: 1280, height: 900});
  await page.locator('aside nav [data-view=board]').click();
  await page.locator('.automation-results-table tr[data-result-id]').first().waitFor();
  const order = () =>
      page
        .locator('.automation-results-table tr[data-result-id]')
        .evaluateAll((rows) => rows.map((r) => r.dataset.resultId))
        .then((list) => list.map((id) => title[id])),
    groups = () =>
      page
        .locator('.record-group-row')
        .evaluateAll((rows) =>
          rows.map((r) =>
            [...r.querySelector('.record-group-label').children]
              .map((part) => part.textContent)
              .join(' · '),
          ),
        ),
    cell = (name, column) =>
      page.locator(`tr[data-result-id="${ids[name]}"] td[data-column="${column}"]`).textContent(),
    choose = (id, value) => page.locator('#' + id).selectOption(value);
  // Every field has its own sortable header; the applicant system follows the source.
  assert.deepEqual(
    await page
      .locator('.automation-results-table thead th')
      .evaluateAll((cells) => cells.map((c) => c.dataset.column)),
    ['selection', 'title', 'company', 'location', 'source', 'ats', 'score', 'updatedAt', 'status'],
  );
  assert.equal(await cell('Backend Engineer', 'ats'), 'Lever');
  assert.equal(await cell('Frontend Engineer', 'ats'), 'Greenhouse');
  assert.equal(await cell('Data Engineer', 'ats'), '—');
  assert.equal(await cell('Data Engineer', 'source'), 'example.test');
  assert.equal(await cell('Data Engineer', 'company'), 'Beta');
  // Company sorts ascending first, then descending; empty companies stay last.
  await page.locator('[data-result-sort=company]').click();
  let rows = await order();
  assert.match(await cell(rows[0], 'company'), /acme/i);
  assert.equal(rows.at(-1), 'Unnamed employer role');
  await page.locator('[data-result-sort=company]').click();
  rows = await order();
  assert.equal(rows[0], 'Data Engineer');
  assert.equal(rows.at(-1), 'Unnamed employer role');
  assert.equal(
    await page.locator('th[data-column=company]').getAttribute('aria-sort'),
    'descending',
  );
  // The company filter joins spellings and counts all records.
  assert.deepEqual(
    await page
      .locator('#automation-result-company option')
      .evaluateAll((options) => options.map((o) => o.textContent)),
    ['All companies', 'Acme (11)', 'Beta (1)', 'Company not given (1)'],
  );
  await choose('automation-result-company', 'acme');
  rows = await order();
  assert.equal(rows.length, 11);
  assert.ok(!rows.includes('Data Engineer'));
  await choose('automation-result-company', '');
  await choose('automation-result-ats', 'lever');
  assert.deepEqual(await order(), ['Backend Engineer']);
  await choose('automation-result-ats', '');
  // Grouping keeps the score order between and inside groups and counts each group.
  await page.locator('[data-result-sort=score]').click();
  if ((await page.locator('th[data-column=score]').getAttribute('aria-sort')) !== 'descending')
    await page.locator('[data-result-sort=score]').click();
  await choose('automation-result-page-size', '10');
  await choose('automation-result-group', 'company');
  assert.deepEqual(await groups(), ['Beta · 1 record', 'Acme · 11 records']);
  assert.deepEqual((await order()).slice(0, 3), [
    'Data Engineer',
    'Backend Engineer',
    'Frontend Engineer',
  ]);
  if (screenshot) await page.screenshot({path: screenshot});
  // The view survives pagination and a reload.
  await page.getByRole('button', {name: 'Next'}).click();
  assert.deepEqual(await groups(), [
    'Acme · 11 records · continued',
    'Company not given · 1 record',
  ]);
  await page.reload();
  await page.locator('aside nav [data-view=board]').click();
  await page.locator('.record-group-row').first().waitFor();
  assert.equal(await page.locator('#automation-result-group').inputValue(), 'company');
  assert.equal(await page.locator('th[data-column=score]').getAttribute('aria-sort'), 'descending');
  assert.deepEqual(await groups(), ['Beta · 1 record', 'Acme · 11 records']);
  // The keyboard cursor moves over records only, not group headings.
  await page.locator('h1').click();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  assert.equal(
    title[await page.locator('tr[data-cursor=true]').getAttribute('data-result-id')],
    'Backend Engineer',
  );
  console.log('record grouping smoke passed');
} finally {
  await app.close();
}
