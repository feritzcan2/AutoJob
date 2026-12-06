import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {WorkspaceDatabase} from '../app/workspaces/database.mjs';
import {AutomationStore} from '../app/automation/store.mjs';
import {WebTasks} from '../app/automation/web-template.mjs';
import {automationWorkflow} from '../app/automation/worker.mjs';
import {researchUrl} from '../app/automation/page-content.mjs';
import {
  automationTemplate,
  reusableTemplate,
  webUrl,
  automationTable,
  automationCells,
  automationTextCells,
} from '../app/templates/catalog.mjs';
import {validate} from '../app/agents/tool-schema.mjs';
import {startTestServer} from './helpers/tool-server.mjs';
import {
  createBackup,
  stageRestore,
  applyPendingRestore,
  pruneLogs,
} from '../app/system/data-management.mjs';
import {prepareAutomationChat} from '../src/automation-chat.js';
import {removeAfterTests} from './helpers/temp-directory.mjs';

const setup = {
  title: 'Berlin’de ev',
  goal: 'Uygun evleri bul',
  criteria: {location: 'Berlin', budget: '1500 EUR warm', requirements: '2 oda'},
  sources: ['https://example.com/homes'],
};
function fixture(t) {
  const store = new WorkspaceDatabase(':memory:');
  t.after(() => store.close());
  const db = new AutomationStore(store),
    a = db.create('housing', setup);
  return {store, db, id: a.id};
}
function trial(db, id) {
  db.review(id);
  const run = db.begin(id, 'trial');
  db.observe(id, run.id, 'https://example.com/homes', 'Actual rental listings');
  db.finish(id, run.id, 'completed', 'İlanlar gözlendi');
  return run;
}
function record(db, id, run, key = '1', proposal = 'Merhaba, bu evle ilgileniyorum.', assessment) {
  return db.record(id, run.id, {
    key,
    url: 'https://example.com/homes/' + key,
    title: 'İki odalı ev',
    summary: 'Berlin, 1400 EUR warm',
    proposal,
    ...(assessment ? {assessment} : {}),
  });
}
// Automatic submission needs a current score with verified mandatory conditions.
function scoredRecord(db, id, run, key = '1', proposal = 'Merhaba, bu evle ilgileniyorum.') {
  return record(db, id, run, key, proposal, {
    score: 95,
    eligibility: 'verified',
    eligibilityReason: 'Fixture: mandatory conditions met',
    summary: 'Fits criteria',
  });
}
const settle = () => new Promise((r) => setImmediate(r));

test('explicit trial skip permits execution only for the reviewed revision without starting work', (t) => {
  const {db, id} = fixture(t);
  assert.throws(() => db.skipTrial(id), /setup card/);
  db.review(id);
  const trialRun = db.begin(id, 'trial');
  assert.throws(() => db.skipTrial(id), /running automation/);
  db.finish(id, trialRun.id, 'blocked', 'Access unavailable');
  const before = db.runs(id).length,
    a = db.skipTrial(id);
  assert.equal(a.trial.status, 'skipped');
  assert.equal(a.status, 'ready');
  assert.equal(a.nextRunAt, null);
  assert.equal(db.runs(id).length, before);
  assert.equal(a.trial.runId, undefined);
  db.enable(id);
  const run = db.begin(id, 'run');
  assert.equal(run.kind, 'run');
  db.finish(id, run.id, 'completed', 'Done');
  db.save(id, {goal: 'Updated search'});
  assert.equal(db.get(id).trial.status, 'skipped');
  assert.throws(() => db.enable(id), /Save the setup/);
  assert.throws(() => db.skipTrial(id), /setup card/);
  db.review(id);
  assert.equal(db.begin(id, 'run').kind, 'run');
});

test('profile fields preserve trial history while requiring review and clearing old approvals', (t) => {
  const {db, id} = fixture(t),
    trialRun = trial(db, id),
    original = db.get(id).trial;
  const run = db.begin(id, 'run'),
    item = record(db, id, run);
  db.finish(id, run.id, 'completed', 'Prepared');
  db.approve(id, item.id);
  for (const input of [
    {title: 'Updated title'},
    {goal: 'Updated goal'},
    {criteria: {...setup.criteria, budget: '1600 EUR'}},
    {facts: 'Available next month'},
    {instructions: 'Include furnished homes'},
    {sources: ['https://second.example/homes']},
  ]) {
    const saved = db.save(id, input);
    assert.deepEqual(saved.trial, {...original, revision: saved.revision});
    assert.equal(db.run(trialRun.id).revision, original.revision);
    assert.equal(saved.reviewedRevision, null);
    assert.equal(saved.nextRunAt, null);
    assert.equal(db.result(id, item.id).approvedDigest, undefined);
    assert.throws(() => db.enable(id), /Save the setup/);
    db.review(id);
    assert.equal(db.enable(id).status, 'enabled');
    db.pause(id);
  }
  assert.equal(db.runs(id).filter((run) => run.kind === 'trial').length, 1);
});

for (const state of ['missing', 'failed', 'stale'])
  test(`profile edits do not grant a trial when the previous trial is ${state}`, (t) => {
    const {db, id} = fixture(t);
    if (state === 'failed') {
      db.review(id);
      const run = db.begin(id, 'trial');
      db.finish(id, run.id, 'blocked', 'Login required');
    }
    if (state === 'stale') {
      trial(db, id);
      const a = db.get(id);
      db.put({...a, trial: {...a.trial, revision: 0}});
    }
    db.save(id, {facts: 'Updated personal information'});
    db.review(id);
    assert.equal(db.get(id).trial, null);
    assert.equal(db.enable(id).status, 'enabled');
  });

test('agent table edits persist without changing plan review, action authority or result evidence', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  const run = db.begin(id, 'run'),
    item = record(db, id, run);
  db.finish(id, run.id, 'completed', 'Prepared');
  db.approve(id, item.id);
  db.star(id, item.id, true);
  const before = db.get(id),
    saved = db.result(id, item.id),
    interview = db.begin(id, 'interview');
  const flow = automationWorkflow({
    db,
    run: interview,
    signal: new AbortController().signal,
    browser: {
      call() {
        throw Error('No browser work needed');
      },
    },
    report: () => {},
  });
  const table = {
    title: 'Kiralık evler',
    columns: [
      {key: 'source', label: 'Site', type: 'text'},
      {key: 'title', label: 'Ev', type: 'text'},
      {key: 'rent', label: 'Warmmiete (€)', type: 'money'},
      {key: 'rooms', label: 'Oda', type: 'number'},
      {key: 'available', label: 'Taşınma', type: 'date'},
    ],
  };
  await flow.call(id, interview.id, 'configure_workspace_table', table);
  const updated = await flow.call(id, interview.id, 'update_workspace_cells', {
    itemId: item.id,
    cells: [
      {key: 'rent', value: '1400.50'},
      {key: 'rooms', value: '2'},
      {key: 'available', value: '2026-11-01'},
    ],
  });
  assert.deepEqual(updated.cells, {rent: '1400.5', rooms: '2', available: '2026-11-01'});
  for (const field of [
    'status',
    'digest',
    'approvedDigest',
    'proposal',
    'revision',
    'url',
    'updatedAt',
    'starred',
  ])
    assert.equal(updated[field], saved[field]);
  for (const field of ['mode', 'revision', 'reviewedRevision', 'intervalMinutes'])
    assert.equal(db.get(id)[field], before[field]);
  assert.deepEqual(db.get(id).trial, before.trial);
  assert.equal(db.results(id).length, 1);
  const other = db.create('housing', setup),
    otherRun = db.begin(other.id, 'interview');
  await assert.rejects(
    flow.call(other.id, otherRun.id, 'configure_workspace_table', table),
    /Invalid/,
  );
  assert.throws(() => db.updateCells(other.id, item.id, []), /this workspace/);
  const template = db.saveTemplate({...automationTemplate('housing'), table});
  assert.deepEqual(reusableTemplate(template).table, table);
  db.finish(id, interview.id, 'completed', 'Table updated');
  const next = db.begin(id, 'run');
  const rerecorded = record(db, id, next);
  assert.deepEqual(rerecorded.cells, updated.cells);
  assert.equal(rerecorded.starred, true);
});

test('table schema and cells reject authority fields, unsafe URLs and ambiguous typed values', () => {
  const table = {
    title: 'Evler',
    columns: [
      {key: 'source', label: 'Site', type: 'text'},
      {key: 'title', label: 'Ev', type: 'text'},
      {key: 'price', label: 'Kira', type: 'money'},
      {key: 'date', label: 'Tarih', type: 'date'},
      {key: 'link', label: 'Bağlantı', type: 'url'},
    ],
  };
  assert.deepEqual(automationTable(table), table);
  for (const key of ['status', 'updatedAt', '__proto__', 'constructor', 'source'])
    assert.throws(() =>
      automationTable({...table, columns: [...table.columns, {key, label: 'X', type: 'text'}]}),
    );
  assert.throws(() => automationTable({...table, columns: table.columns.slice(1)}), /must be kept/);
  for (const [key, value] of [
    ['price', '1.400,50'],
    ['price', 'NaN'],
    ['date', '2026-02-30'],
    ['link', 'javascript:alert(1)'],
    ['link', 'https://user:pass@example.com'],
    ['status', 'completed'],
  ])
    assert.throws(() => automationCells([{key, value}], table));
  assert.deepEqual(automationCells([{key: 'price', value: ''}], table), {price: ''});
  assert.throws(
    () =>
      automationCells(
        [
          {key: 'price', value: '1'},
          {key: 'price', value: '2'},
        ],
        table,
      ),
    /unique custom column/,
  );
});

test('incomplete interview drafts preserve source requests without granting them browser access', () => {
  const pending = prepareAutomationChat('Randevu bul', {
    goal: '',
    criteria: {},
    sources: ['sen bul', 'https://example.com/results#top'],
  });
  assert.deepEqual(pending.draft.sources, ['https://example.com/results#top']);
  assert.equal(pending.draft.goal, '');
  assert.match(pending.message, /sen bul/);
  assert.throws(
    () => prepareAutomationChat('Randevu bul', {sources: ['https://user:secret@example.com']}),
    /user credentials/,
  );
  assert.throws(
    () => prepareAutomationChat('Randevu bul', {sources: ['file:///etc/passwd']}),
    /HTTP/,
  );
  assert.throws(() => prepareAutomationChat('x'.repeat(12000), {sources: ['sen bul']}), /12000/);
});

test('Agent settings can be saved during a run without changing its plan or action authority', (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.enable(id);
  const run = db.begin(id, 'run'),
    before = db.get(id),
    settings = {...before.agentSettings, network: false};
  db.save(id, {agentSettings: settings});
  const after = db.get(id);
  assert.deepEqual(after.agentSettings, settings);
  for (const key of ['revision', 'reviewedRevision', 'mode', 'status', 'goal', 'nextRunAt'])
    assert.deepEqual(after[key], before[key]);
  assert.deepEqual(after.trial, before.trial);
  assert.equal(db.run(run.id).status, 'running');
  assert.throws(() => db.save(id, {agentSettings: settings, goal: 'Changed'}), /Stop the running/);
  assert.throws(
    () => db.save(id, {agentSettings: {...settings, provider: 'unknown'}}),
    /Unsupported provider/,
  );
});

test('Chrome profile selection persists, pauses the workspace and keeps the plan, trial and records', (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  const before = db.get(id);
  const selected = db.save(id, {chromeProfile: {directory: 'Profile 1', name: 'Work'}});
  assert.equal(db.get(id).chromeProfile.directory, 'Profile 1');
  assert.equal(db.get(id).browserMode, undefined);
  assert.equal(selected.revision, before.revision);
  assert.equal(selected.reviewedRevision, before.reviewedRevision);
  assert.deepEqual(selected.trial, before.trial);
  assert.equal(selected.status, 'paused');
  assert.equal(db.enable(id).status, 'enabled');
  assert.throws(
    () => db.save(id, {chromeProfile: {directory: '../other', name: 'Other'}}),
    /profil/,
  );
  const run = db.begin(id, 'trial');
  assert.throws(() => db.save(id, {chromeProfile: null}), /Stop the running/);
  db.finish(id, run.id, 'interrupted', 'Stopped');
});

test('Chrome profile changes preserve the successful trial and allow restarting without another trial', (t) => {
  const {db, id} = fixture(t);
  db.save(id, {browserMode: 'jev'});
  trial(db, id);
  const before = db.get(id);
  for (const chromeProfile of [
    {directory: 'Default', name: 'Personal'},
    {directory: 'Profile 2', name: 'Work'},
    null,
  ]) {
    db.enable(id);
    const saved = db.save(id, {chromeProfile});
    assert.deepEqual(saved.trial, before.trial);
    assert.equal(saved.revision, before.revision);
    assert.equal(saved.reviewedRevision, before.reviewedRevision);
    assert.equal(saved.status, 'paused');
    assert.equal(saved.nextRunAt, null);
    assert.equal(db.enable(id).status, 'enabled');
    const run = db.begin(id, 'run');
    db.finish(id, run.id, 'completed', 'Done');
  }
  const changed = db.save(id, {
    chromeProfile: {directory: 'Default', name: 'Personal'},
    goal: 'Find other homes',
  });
  assert.deepEqual(changed.trial, {...before.trial, revision: changed.revision});
  assert.equal(changed.reviewedRevision, null);
  assert.throws(() => db.enable(id), /Save the setup/);
});

test('trial retries cannot repeat a historical blocker without a new browser attempt', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  const previous = db.begin(id, 'trial');
  db.finish(id, previous.id, 'blocked', 'Old IP block');
  const run = db.begin(id, 'trial'),
    reports = [];
  const flow = automationWorkflow({
    db,
    run,
    signal: {aborted: false},
    browser: {
      call: async () => {
        throw Error('Chrome disconnected now');
      },
    },
    report: (...args) => reports.push(args),
  });
  for (const status of ['blocked', 'failed', 'completed'])
    await assert.rejects(
      flow.call(id, run.id, 'finish_automation_run', {status, summary: 'Old IP block'}),
      /has not checked the source yet/,
    );
  assert.equal(reports.length, 0);
  assert.equal(db.run(run.id).status, 'running');
  await assert.rejects(
    flow.call(id, run.id, 'browser_open', {url: setup.sources[0]}),
    /Chrome disconnected now/,
  );
  await flow.call(id, run.id, 'finish_automation_run', {
    status: 'blocked',
    summary: 'Chrome disconnected now',
  });
  assert.equal(reports.length, 1);
  assert.equal(reports[0][3], 'Chrome disconnected now');
});

test('job and housing templates share the runtime without creating legacy candidate tables', (t) => {
  const {store, db, id} = fixture(t),
    jobs = db.create('job-search', {title: 'Jobs'});
  assert.equal(store.workspaces.exists('candidates'), false);
  assert.equal(db.get(id).templateId, 'housing');
  assert.equal(db.get(jobs.id).templateId, 'job-search');
  db.rename(jobs.id, 'Renamed jobs');
  assert.notEqual(db.get(id).title, 'Renamed jobs');
  assert.equal(
    db.template(jobs.templateId).execution.driver,
    db.template('housing').execution.driver,
  );
});
test('reusable templates carry questions and workflow, never instance data or activation authority', (t) => {
  const {db, id} = fixture(t),
    base = automationTemplate('housing');
  const template = db.saveTemplate({
    ...base,
    title: 'Berlin evleri',
    description: 'Ev arama başlangıcı',
    guidance: 'Read listings and prepare a message',
    facts: 'Private person',
    sources: ['https://private.example'],
    mode: 'auto',
    trial: {status: 'passed'},
  });
  const portable = reusableTemplate(template);
  assert.equal(portable.facts, undefined);
  assert.equal(portable.sources, undefined);
  assert.equal(portable.trial, undefined);
  assert.equal(portable.defaultMode, 'observe');
  const a = db.create(template.id);
  assert.deepEqual(a.criteria, {});
  assert.equal(a.goal, '');
  assert.equal(a.mode, 'observe');
  assert.equal(a.trial, null);
  assert.equal(db.template(a.templateId).guidance, template.guidance);
  assert.equal(db.catalog().length, 5);
  assert.equal(db.get(id).title, setup.title);
  assert.throws(
    () => db.saveTemplate({...base, fields: [...base.fields, base.fields[0]]}),
    /must be unique/,
  );
});
test('completed goals stop scheduling; timeouts block retries and respect concurrency', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.enable(id);
  const runtime = new WebTasks(db, {concurrency: 1, launch: async () => ({close: async () => {}})});
  t.after(() => runtime.close());
  await runtime.start(id);
  const other = db.create('housing', setup);
  trial(db, other.id);
  await assert.rejects(runtime.start(other.id), /At most/);
  runtime.report(
    id,
    runtime.active.get(id).run.id,
    'completed',
    'User-defined goal achieved',
    true,
  );
  await runtime.finish(id);
  assert.equal(db.get(id).status, 'complete');
  await runtime.tick();
  assert.equal(runtime.active.size, 0);
  db.enable(id);
  await runtime.start(id);
  await runtime.finish(id, 'timeout', 'Timed out');
  assert.equal(db.get(id).status, 'blocked');
  await runtime.tick();
  assert.equal(runtime.active.size, 0);
});
test('profile edits require review but preserve a successful trial', (t) => {
  const {db, id} = fixture(t);
  assert.throws(() => db.enable(id), /Save the setup/);
  assert.throws(() => db.begin(id, 'trial'), /setup/);
  db.review(id);
  let run = db.begin(id, 'trial');
  const result = db.finish(id, run.id, 'completed', 'No actual browser');
  assert.equal(result.status, 'failed');
  assert.equal(db.enable(id).status, 'enabled');
  trial(db, id);
  db.enable(id);
  assert.equal(db.get(id).status, 'enabled');
  db.pause(id);
  db.save(id, {criteria: {...setup.criteria, budget: '1600 EUR'}});
  assert.equal(db.get(id).trial.status, 'passed');
  assert.equal(db.get(id).status, 'draft');
  assert.throws(() => db.begin(id, 'run'));
  db.review(id);
  assert.equal(db.begin(id, 'run').kind, 'run');
});
test('every source origin needs evidence; blocked trials never pass', (t) => {
  const {db, id} = fixture(t);
  db.save(id, {sources: [...setup.sources, 'https://second.example/']});
  db.review(id);
  const run = db.begin(id, 'trial');
  db.observe(id, run.id, setup.sources[0], 'Observed');
  assert.equal(db.finish(id, run.id, 'completed', 'Done').status, 'failed');
  const blocked = db.begin(id, 'trial');
  for (const url of db.get(id).sources) db.observe(id, blocked.id, url, 'Login required');
  db.finish(id, blocked.id, 'blocked', 'Login needed');
  assert.equal(db.get(id).trial.status, 'failed');
});
test('optional action tracking respects the saved mode and the explicit submission request', (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.save(id, {mode: 'observe'});
  let run = db.begin(id, 'run'),
    item = scoredRecord(db, id, run);
  assert.throws(() => db.reserve(id, run.id, item.id), /observe/);
  db.finish(id, run.id, 'completed', 'Found');
  db.save(id, {mode: 'prepare'});
  run = db.begin(id, 'run');
  item = scoredRecord(db, id, run, '1', 'Changed message');
  // No draft approval: outside auto mode only the user's execute request submits.
  assert.throws(() => db.reserve(id, run.id, item.id), /user request/);
  db.finish(id, run.id, 'completed', 'Review');
  const execute = db.template('housing').recordOperations.execute,
    task = db.store.workspaces.tasks.enqueue(id, {
      recordOperation: 'execute',
      operation: execute.id,
      capability: execute.capability,
      recordId: item.id,
      subject: item.id,
      sources: [item.url],
      lockKey: 'submit',
      request: {manual: true, direct: true, revision: db.get(id).revision, at: Date.now()},
    });
  run = db.begin(id, {kind: 'run', taskId: task.id});
  assert.equal(db.run(run.id).request.manual, true);
  db.reserve(id, run.id, item.id);
  assert.equal(db.run(run.id).actionId, item.id);
  db.observe(id, run.id, item.url, 'Message sent');
  db.resolve(id, run.id, item.id, {status: 'completed', evidence: 'Message sent', url: item.url});
  assert.equal(db.run(run.id).actionId, null);
  db.finish(id, run.id, 'completed', 'Sent');
  assert.equal(db.result(id, item.id).status, 'completed');
  run = db.begin(id, 'trial');
  item = record(db, id, run, '2');
  assert.throws(() => db.reserve(id, run.id, item.id), /observe/);
  db.finish(id, run.id, 'blocked', 'Test');
});
test('interrupted attempts stay protected while other listings have no daily quota', (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.save(id, {mode: 'auto', maxActionsPerDay: 1});
  let run = db.begin(id, 'run'),
    item = scoredRecord(db, id, run);
  db.reserve(id, run.id, item.id);
  db.finish(id, run.id, 'interrupted', 'Stopped');
  assert.equal(db.result(id, item.id).status, 'uncertain');
  run = db.begin(id, 'run');
  const duplicate = db.record(id, run.id, {
    key: 'different-key',
    url: item.url,
    title: 'Again',
    summary: 'Again',
    proposal: 'New words',
  });
  assert.equal(duplicate.id, item.id);
  assert.equal(duplicate.duplicate, true);
  assert.throws(() => db.reserve(id, run.id, item.id));
  const second = scoredRecord(db, id, run, '2');
  assert.equal(db.reserve(id, run.id, second.id).reserved, true);
  db.observe(id, run.id, second.url, 'Second sent');
  db.resolve(id, run.id, second.id, {
    status: 'completed',
    evidence: 'Second sent',
    url: second.url,
  });
  db.observe(id, run.id, item.url, 'Previously sent');
  db.resolve(id, run.id, item.id, {
    status: 'completed',
    evidence: 'History confirms message',
    url: item.url,
  });
  db.finish(id, run.id, 'completed', 'Verified');
  assert.equal(db.result(id, item.id).status, 'completed');
});
test('counts, export data and approval invalidation cover every result', (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  const run = db.begin(id, 'run');
  let first;
  for (let n = 0; n < 503; n++) {
    const item = record(db, id, run, String(n));
    if (!first) first = item;
  }
  db.finish(id, run.id, 'completed', 'Prepared');
  db.approve(id, first.id);
  assert.equal(db.results(id).length, 503);
  assert.equal(db.resultCounts(id).resultCount, 503);
  assert.equal(db.resultCounts(id).pendingCount, 502);
  db.save(id, {goal: 'Find a different home'});
  assert.equal(db.result(id, first.id).approvedDigest, undefined);
  assert.equal(db.resultCounts(id).pendingCount, 503);
});
test('scheduler reserves once and holds a blocked source until an explicit retry', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.enable(id);
  let launches = 0,
    closes = 0;
  const runtime = new WebTasks(db, {
    launch: async () => {
      launches++;
      return {
        close: async () => {
          closes++;
        },
      };
    },
  });
  t.after(() => runtime.close());
  await runtime.tick();
  await runtime.tick();
  await settle();
  assert.equal(launches, 1);
  await assert.rejects(runtime.start(id), /already/);
  const run = runtime.active.get(id).run;
  runtime.report(id, run.id, 'blocked', 'Login expired');
  await runtime.finish(id);
  assert.equal(closes, 1);
  assert.equal(db.get(id).status, 'enabled');
  await runtime.tick();
  assert.equal(launches, 1);
  assert.equal(db.sources(id)[0].blocked, true);
  await runtime.runSource(id, setup.sources[0]);
  await settle();
  assert.equal(launches, 2);
  await runtime.pause(id);
  assert.equal(db.get(id).status, 'paused');
});
test('stop during launch waits for termination and stale sessions cannot mutate', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  let release,
    closed = 0;
  const runtime = new WebTasks(db, {
    launch: () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            close: async () => {
              closed++;
            },
          });
      }),
  });
  t.after(() => runtime.close());
  const start = runtime.start(id);
  await settle();
  const stop = runtime.pause(id);
  release();
  await Promise.all([start, stop]);
  assert.equal(closed, 1);
  assert.equal(db.runs(id)[0].status, 'interrupted');
  assert.throws(() => db.record(id, db.runs(id)[0].id, {...setup}));
});
test('restart holds the reserved record without suspending its automation', (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.save(id, {mode: 'auto'});
  db.enable(id);
  const run = db.begin(id, 'run'),
    item = scoredRecord(db, id, run);
  db.reserve(id, run.id, item.id);
  db.recover();
  assert.equal(db.result(id, item.id).status, 'uncertain');
  assert.equal(db.get(id).status, 'enabled');
  assert.equal(db.run(run.id).status, 'interrupted');
});
test('a new trial pauses an existing schedule; graceful shutdown holds only uncertain records', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  db.enable(id);
  const attempt = db.begin(id, 'trial');
  assert.equal(db.get(id).status, 'paused');
  db.finish(id, attempt.id, 'blocked', 'Session expired');
  assert.equal(db.enable(id).status, 'enabled');
  trial(db, id);
  db.save(id, {mode: 'auto'});
  db.enable(id);
  const runtime = new WebTasks(db, {launch: async () => ({close: async () => {}})});
  t.after(() => runtime.close());
  const run = await runtime.start(id),
    item = scoredRecord(db, id, run);
  db.reserve(id, run.id, item.id);
  await runtime.close();
  assert.equal(db.get(id).status, 'enabled');
  assert.equal(db.result(id, item.id).status, 'uncertain');
});
test('log cleanup removes completed automation output and preserves active run output', async (t) => {
  const {store} = fixture(t),
    data = await mkdtemp(path.join(tmpdir(), 'loop-retention-'));
  removeAfterTests(data);
  for (const id of ['active', 'complete']) {
    await mkdir(path.join(data, 'automations', 'runs', id), {recursive: true});
    await writeFile(path.join(data, 'automations', 'runs', id, 'terminal.log'), 'Output');
  }
  const result = await pruneLogs({
    dataDirectory: data,
    db: store.db,
    clear: true,
    activeBackgroundRunIds: ['active'],
  });
  assert.equal(result.terminalFiles, 1);
  assert.equal(
    await readFile(path.join(data, 'automations', 'runs', 'active', 'terminal.log'), 'utf8'),
    'Output',
  );
  await assert.rejects(
    readFile(path.join(data, 'automations', 'runs', 'complete', 'terminal.log')),
  );
});
test('a failed process close retains the slot until a later stop confirms termination', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  let stops = 0;
  const runtime = new WebTasks(db, {
    launch: async () => ({
      close: async () => {
        if (++stops === 1) throw Error('Still running');
      },
    }),
  });
  t.after(() => runtime.close());
  await runtime.start(id);
  await assert.rejects(runtime.pause(id), /Still running/);
  assert.equal(runtime.active.size, 1);
  assert.equal(db.get(id).status, 'blocked');
  await assert.rejects(runtime.start(id), /already/);
  await runtime.pause(id);
  assert.equal(runtime.active.size, 0);
  assert.equal(stops, 2);
});
test('browser tools enforce session ownership without imposing step limits', async (t) => {
  const {store, db, id} = fixture(t);
  trial(db, id);
  db.save(id, {maxBrowserSteps: 5});
  const run = db.begin(id, 'run'),
    controller = new AbortController();
  let writes = 0;
  const browser = {
    async call(owner, name, args) {
      if (name === 'browser_click') writes++;
      return {
        content: [
          {
            type: 'text',
            text: '### Page\n- Page URL: https://example.com/homes\n- Heading: Actual listings',
          },
        ],
      };
    },
  };
  const flow = automationWorkflow({
    db,
    run,
    signal: controller.signal,
    browser,
    report: (id, runId, status, summary) => db.finish(id, runId, status, summary),
  });
  await assert.rejects(flow.call('foreign', run.id, 'get_automation_context', {}), /Invalid/);
  await assert.rejects(flow.call(id, run.id, 'save_automation_plan', {}), /setup/);
  await flow.call(id, run.id, 'browser_open', {url: 'https://other.example/'});
  await flow.call(id, run.id, 'browser_interact', {operation: 'click', ref: 'e1'});
  assert.equal(writes, 1);
  const mcp = await startTestServer(store, flow);
  t.after(() => mcp.close());
  const token = mcp.grant(id, run.id);
  const call = async (method, params) => {
    const r = await fetch(mcp.endpoint, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    });
    return r.json();
  };
  const list = (await call('tools/list')).result.tools.map((t) => t.name);
  assert.ok(list.includes('browser_open'));
  assert.ok(!list.includes('browser_run_code'));
  assert.ok(!list.includes('record_submission'));
  const denied = await call('tools/call', {name: 'browser_click', arguments: {ref: 'e1'}});
  assert.equal(denied.result.isError, true);
  await flow.call(id, run.id, 'browser_read', {});
  assert.equal(db.run(run.id).observations.length, 4);
  while (db.run(run.id).browserSteps < 8) await flow.call(id, run.id, 'browser_read', {});
  assert.equal(db.run(run.id).browserSteps, 8);
  controller.abort();
  await assert.rejects(flow.call(id, run.id, 'get_automation_context', {}), /Invalid/);
});
test('interviews can research and interact without activating sources or scheduling work', async (t) => {
  const {db, id} = fixture(t),
    run = db.begin(id, 'interview'),
    controller = new AbortController();
  let current = '',
    calls = 0;
  const browser = {
    async call(owner, name, args) {
      calls++;
      if (name === 'browser_navigate') current = args.url;
      return {
        content: [
          {
            type: 'text',
            text: '### Page\n- Page URL: ' + current + '\n- Official appointment instructions',
          },
        ],
      };
    },
  };
  const flow = automationWorkflow({db, run, signal: controller.signal, browser, report: () => {}});
  const schema = flow.tools.find((t) => t.name === 'save_automation_plan').inputSchema;
  assert.deepEqual(schema.properties.criteria.items.properties.key.enum, [
    'location',
    'budget',
    'requirements',
    'introduction',
    'hard_rules',
    'ranking',
    'score_threshold',
    'auto_apply_unverified',
    'auto_contacts',
    'save_score_threshold',
  ]);
  assert.doesNotThrow(() =>
    validate(flow.tools.find((t) => t.name === 'research_automation_source').inputSchema, {
      url: 'https://official.example/appointments',
    }),
  );
  assert.doesNotThrow(() =>
    validate(flow.tools.find((t) => t.name === 'reply_to_user').inputSchema, {
      message: 'Kaynakları inceliyorum',
    }),
  );
  await flow.call(id, run.id, 'research_automation_source', {
    url: 'https://official.example/appointments',
  });
  assert.equal(db.run(run.id).observations.length, 1);
  assert.deepEqual(db.get(id).sources, setup.sources);
  assert.equal(db.get(id).reviewedRevision, null);
  const previous = calls;
  await flow.call(id, run.id, 'browser_interact', {operation: 'click', ref: 'e1'});
  assert.equal(calls, previous + 3);
  await assert.rejects(
    flow.call(id, run.id, 'research_automation_source', {url: 'http://127.0.0.1/private'}),
    /public web domain/,
  );
  while (db.run(run.id).browserSteps < 12) await flow.call(id, run.id, 'browser_read', {});
  await flow.call(id, run.id, 'browser_read', {});
  assert.equal(db.run(run.id).browserSteps, 13);
  for (const url of [
    'http://localhost/a',
    'http://service.internal/',
    'http://[::1]/',
    'file:///etc/passwd',
  ])
    assert.throws(() => researchUrl(url));
  db.finish(id, run.id, 'completed', 'Sources researched');
  trial(db, id);
  const trialRun = db.begin(id, 'trial'),
    trialFlow = automationWorkflow({
      db,
      run: trialRun,
      signal: controller.signal,
      browser,
      report: () => {},
    });
  await assert.rejects(
    trialFlow.call(id, trialRun.id, 'research_automation_source', {
      url: 'https://unapproved.example/',
    }),
    /setup/,
  );
});
test('complete navigation history survives excerpt rotation without bloating agent context', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  const run = db.begin(id, 'run');
  for (let n = 1; n <= 35; n++)
    db.observe(id, run.id, `https://example.com/homes?page=${n}`, 'Listings observed '.repeat(120));
  const saved = db.run(run.id);
  assert.equal(saved.observations.length, 20);
  assert.equal(saved.navigation.length, 35);
  assert.equal(saved.navigation[0].url, 'https://example.com/homes?page=1');
  assert.equal(saved.navigation.at(-1).url, 'https://example.com/homes?page=35');
  const flow = automationWorkflow({
    db,
    run,
    signal: new AbortController().signal,
    browser: {},
    report: () => {},
  });
  const context = await flow.call(id, run.id, 'get_automation_context', {});
  assert.equal(context.currentRun.navigation, undefined);
  assert.equal(context.currentRun.navigationCount, 35);
  assert.ok(context.previousRuns.every((r) => r.navigation === undefined));
  assert.deepEqual(
    context.currentRun.observations,
    saved.observations.slice(-3).map(({url, at}) => ({url, at})),
  );
  assert.ok(
    context.previousRuns.every(
      (r) => r.observations.length <= 3 && r.observations.every((o) => o.evidence === undefined),
    ),
  );
  assert.ok(!JSON.stringify(context).includes('Listings observed'));
  assert.equal(db.run(run.id).observations[0].evidence.length, 2000);
  db.finish(id, run.id, 'completed', '35 pages observed');
  assert.equal(db.run(run.id).navigation.length, 35);
});
test('interview samples require an observed source detail and cannot authorize or schedule actions', async (t) => {
  const {db, id} = fixture(t),
    run = db.begin(id, 'interview');
  let current = '';
  const browser = {
    async call(owner, name, args) {
      if (name === 'browser_navigate') current = args.url;
      return {
        content: [{type: 'text', text: 'Page URL: ' + current + '\nObserved listing details'}],
      };
    },
  };
  const flow = automationWorkflow({
    db,
    run,
    signal: new AbortController().signal,
    browser,
    report: () => {},
  });
  const sample = {
    url: 'https://example.com/homes/1',
    key: '1',
    title: 'Sample listing',
    summary: 'Observed rent; personal suitability unknown.',
    proposal: '',
  };
  await assert.rejects(
    flow.call(id, run.id, 'record_automation_result', sample),
    /in this round first/,
  );
  await flow.call(id, run.id, 'research_automation_source', {url: sample.url});
  await assert.rejects(
    flow.call(id, run.id, 'record_automation_result', {...sample, proposal: 'Send a message'}),
    /action draft/,
  );
  await flow.call(id, run.id, 'research_automation_source', {url: 'https://outside.example/home'});
  const linked = await flow.call(id, run.id, 'record_automation_result', {
    ...sample,
    url: 'https://outside.example/home',
  });
  assert.equal(linked.url, 'https://outside.example/home');
  assert.equal(linked.trial, true);
  const saved = await flow.call(id, run.id, 'record_automation_result', sample);
  assert.equal(saved.trial, true);
  assert.equal(saved.sampleKind, 'interview');
  assert.equal(saved.status, 'found');
  assert.equal(saved.hasProposal, false);
  assert.equal(db.result(id, saved.id).proposal, '');
  assert.equal(db.resultCounts(id).storedCount, 2);
  assert.equal(db.resultCounts(id).resultCount, 0);
  assert.throws(() => db.reserve(id, run.id, saved.id), /observe/);
  db.finish(id, run.id, 'completed', 'Sources and examples observed');
  assert.equal(db.get(id).reviewedRevision, null);
  assert.equal(db.get(id).trial, null);
  assert.equal(db.get(id).nextRunAt, null);
  assert.throws(() => db.approve(id, saved.id), /current run result/);
  assert.throws(() => db.enable(id), /Save the setup/);
  trial(db, id);
  const liveRun = db.begin(id, 'run'),
    live = record(db, id, liveRun);
  assert.equal(live.id, saved.id);
  assert.equal(live.trial, false);
  assert.equal(live.sampleKind, null);
  assert.equal(db.resultCounts(id).resultCount, 1);
});
for (const kind of ['interview', 'trial'])
  test(`${kind} samples never replace live records or their exact approvals`, (t) => {
    const {db, id} = fixture(t);
    trial(db, id);
    const run = db.begin(id, 'run'),
      saved = record(db, id, run);
    db.finish(id, run.id, 'completed', 'Prepared');
    db.approve(id, saved.id);
    const before = db.result(id, saved.id);
    const sampleRun = db.begin(id, kind);
    db.observe(id, sampleRun.id, before.url, 'Observed listing details');
    const duplicate = record(db, id, sampleRun, '1', '');
    assert.equal(duplicate.duplicate, true);
    assert.deepEqual(db.result(id, saved.id), before);
    assert.equal(db.resultCounts(id).resultCount, 1);
    assert.equal(db.resultCounts(id).storedCount, 1);
  });
test('backup includes automation documents, pauses schedules and clears approvals and trial on restore', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-automation-backup-'));
  removeAfterTests(root);
  const data = path.join(root, 'data');
  await mkdir(data);
  const store = new WorkspaceDatabase(path.join(data, 'jobloop.sqlite')),
    db = new AutomationStore(store),
    a = db.create('housing', setup);
  trial(db, a.id);
  db.enable(a.id);
  const documents = path.join(data, 'automations', 'workspaces', a.id, 'documents');
  await mkdir(documents, {recursive: true});
  await writeFile(path.join(documents, 'intro.txt'), 'A tenant introduction');
  const backup = path.join(root, 'backup');
  await createBackup({dataDirectory: data, db: store.db, destination: backup, appVersion: 'test'});
  assert.equal(
    await readFile(
      path.join(backup, 'automations', 'workspaces', a.id, 'documents', 'intro.txt'),
      'utf8',
    ),
    'A tenant introduction',
  );
  await stageRestore({dataDirectory: data, directory: backup, db: store.db, appVersion: 'test'});
  store.close();
  await applyPendingRestore({dataDirectory: data});
  const restored = new WorkspaceDatabase(path.join(data, 'jobloop.sqlite'));
  t.after(() => restored.close());
  const db2 = new AutomationStore(restored);
  assert.equal(db2.get(a.id).status, 'paused');
  assert.equal(db2.get(a.id).trial, null);
  assert.equal(db2.get(a.id).reviewedRevision, null);
  assert.equal(db2.get(a.id).sourceState[setup.sources[0]].trial, null);
});

test('collector text cells skip values the site did not name', () => {
  const table = {
    columns: [
      {key: 'company', type: 'text'},
      {key: 'location', type: 'text'},
    ],
  };
  assert.deepEqual(automationTextCells({company: undefined, location: ' Berlin '}, table), [
    {key: 'location', value: 'Berlin'},
  ]);
  assert.deepEqual(automationTextCells({company: null, location: '  '}, table), []);
});
test('an action that brings its page reading along is not followed by a second read', async (t) => {
  const {db, id} = fixture(t);
  trial(db, id);
  const run = db.begin(id, 'run'),
    controller = new AbortController(),
    url = 'https://example.com/homes',
    calls = [];
  let mode = 'document';
  const page = (observationMode) => {
    const jevPage = {
      url,
      observationMode,
      clickTargets: [
        {targetId: 't1', label: 'Show more homes'},
        {targetId: 't2', label: 'Submit application'},
      ],
    };
    return {
      jevPage,
      pageContext: {url, tabId: 'tab'},
      content: [{type: 'text', text: `Page URL: ${url}\n${JSON.stringify(jevPage)}`}],
      action: {executed: true},
    };
  };
  const browser = {
    async call(owner, name) {
      calls.push(name);
      return page(name === 'browser_snapshot' ? 'document' : mode);
    },
    currentUrl: async () => url,
  };
  const flow = automationWorkflow({
    db,
    run,
    signal: controller.signal,
    browser,
    report: (id, runId, status, summary) => db.finish(id, runId, status, summary),
  });
  const step = async (args) => {
    calls.length = 0;
    await flow.call(id, run.id, 'browser_interact', args).catch(() => {});
    return [...calls];
  };
  await flow.call(id, run.id, 'browser_read', {});
  // The current observation names the target: no read before, none after.
  assert.deepEqual(await step({operation: 'click', ref: 't1'}), ['browser_click']);
  assert.deepEqual(await step({operation: 'type', ref: 'f1', text: 'Berlin'}), ['browser_type']);
  // An action without the document reading is followed by a read.
  mode = 'compact';
  assert.deepEqual(await step({operation: 'click', ref: 't1'}), [
    'browser_click',
    'browser_snapshot',
  ]);
  // A click that may submit, or one on a target the observation does not name,
  // reads the page first.
  mode = 'document';
  assert.equal((await step({operation: 'click', ref: 't2'}))[0], 'browser_snapshot');
  assert.equal((await step({operation: 'click', ref: 'unknown'}))[0], 'browser_snapshot');
});
