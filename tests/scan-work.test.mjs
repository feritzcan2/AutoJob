import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceDatabase} from '../app/workspaces/database.mjs';
import {AutomationStore} from '../app/automation/store.mjs';
import {automationWorkflow} from '../app/automation/worker.mjs';
import {automationTaskContext} from '../app/automation/task-context.mjs';
import {sourceStop} from '../app/automation/stop.mjs';
import {validate} from '../app/agents/tool-schema.mjs';
import {
  assertActiveSearchUrl,
  completeScanSearch,
  hasUnblockedScanWork,
  scanSearchForUrl,
  scanWorkVerified,
  validateWorkCompletion,
} from '../app/sources/scan-work.mjs';

test('site waits retain reachable details and undiscovered searches across search scopes', () => {
  const run = {
    scan: {
      work: {
        activeSearchId: 'one',
        searches: [
          {id: 'one', status: 'pending', pendingUrls: ['https://blocked.test/role']},
          {id: 'two', status: 'pending', pendingUrls: []},
        ],
      },
    },
  };
  assert.equal(hasUnblockedScanWork(run, ['blocked.test']), true);
  run.scan.work.searches[1].pendingUrls = ['https://blocked.test/other'];
  assert.equal(hasUnblockedScanWork(run, ['blocked.test']), false);
  run.scan.work.searches[1].pendingUrls.push('https://reachable.test/role');
  assert.equal(hasUnblockedScanWork(run, ['blocked.test']), true);
  run.scan.work.searches[1].status = 'completed';
  assert.equal(hasUnblockedScanWork(run, ['blocked.test']), false);
});

const source = 'https://example.test/search',
  p = (n) => source + '?page=' + n;
function fixture(t, template = 'custom') {
  const store = new WorkspaceDatabase(':memory:'),
    db = new AutomationStore(store),
    definition = db.template(template);
  t.after(() => store.close());
  const a = db.create(template, {
    goal: 'Find suitable records',
    criteria: Object.fromEntries(
      definition.fields.filter((f) => f.required).map((f) => [f.id, 'Known criteria']),
    ),
    sources: [source],
  });
  db.review(a.id);
  db.skipTrial(a.id);
  db.enable(a.id);
  const start = () => {
    const task = store.workspaces.tasks.enqueue(a.id, {
      operation: 'scan',
      sourceUrl: source,
      sources: [source],
      lockKey: 'source:' + source,
    });
    return db.begin(a.id, {kind: 'run', taskId: task.id});
  };
  const run = start();
  const observe = (url, links = [], text = 'Observed records') => {
    db.observe(a.id, run.id, url, text, links);
    return {url, text};
  };
  const page = (n, total = 8, url = p(n)) => {
    observe(url);
    return db.reportPage(a.id, run.id, {
      url,
      currentPage: n,
      totalPages: total,
      evidence: `${n} / ${total}`,
      at: db.now(),
    });
  };
  const save = (input, snapshot) =>
    db.saveScanProgress(
      a.id,
      run.id,
      {pendingUrls: [], reason: 'Verified work', ...input},
      snapshot,
    );
  return {store, db, id: a.id, run, start, observe, page, save};
}

for (const template of ['job-search', 'housing', 'custom'])
  test(`${template}: recovery visits cannot roll back the saved page or drop pending work`, (t) => {
    const f = fixture(t, template);
    f.page(7);
    const snapshot = f.observe(p(7), [p(8)]);
    f.save({pendingUrls: [p(8)], processedUrls: [p(7)]}, snapshot);
    const checkpoint = f.db.run(f.run.id).scanPlan.checkpoint;
    const recovery = f.page(1);
    assert.equal(recovery.revisiting, true);
    assert.equal(recovery.observedPage.currentPage, 1);
    assert.equal(recovery.pageProgress.currentPage, 7);
    assert.deepEqual(f.db.run(f.run.id).scan.pendingUrls, [p(8)]);
    assert.deepEqual(f.db.run(f.run.id).scanPlan.checkpoint, checkpoint);
    f.db.finish(f.id, f.run.id, 'interrupted', 'Restart');
    const resumed = f.start();
    assert.deepEqual(resumed.scan.pendingUrls, [p(8)]);
    assert.equal(resumed.pageProgress.currentPage, 7);
    assert.equal(resumed.scanPlan.id, f.run.scanPlan.id);
  });

test('250 pending addresses survive additive batches, truncated reads, omission, technical recovery and restart', (t) => {
  const f = fixture(t),
    urls = Array.from({length: 250}, (_, n) => 'https://example.test/record/' + n),
    snapshot = f.observe(source, urls);
  for (let i = 0; i < urls.length; i += 100)
    f.save({pendingUrls: urls.slice(i, i + 100)}, snapshot);
  assert.equal(f.db.run(f.run.id).scan.pendingUrls.length, 250);
  assert.equal(f.store.workspaces.tasks.get(f.id, f.run.taskId).scan.pendingUrls.length, 250);
  assert.equal(f.db.sources(f.id)[0].scan.pendingUrls.length, 250);
  f.save({pendingUrls: []}, snapshot);
  assert.equal(f.db.scanQueue(f.id, f.run.id, {}).total, 250, 'Omission cannot erase pending work');
  const all = [];
  let offset = 0;
  do {
    const part = f.db.scanQueue(f.id, f.run.id, {offset});
    assert.ok(part.pendingUrls.length <= 100);
    all.push(...part.pendingUrls);
    offset = part.nextOffset;
  } while (offset !== null);
  assert.deepEqual(all, urls);
  const ctx = automationTaskContext(f.db, f.id, f.db.run(f.run.id));
  assert.equal(ctx.scanProgress.pendingCount, 250);
  assert.equal(ctx.scanProgress.pendingUrls.length, 100);
  assert.equal(ctx.scanPlan.checkpoint.pendingUrls.length, 100);
  f.save({processedUrls: urls.slice(0, 100)}, snapshot);
  assert.deepEqual(f.db.scanQueue(f.id, f.run.id, {}).pendingUrls, urls.slice(100, 200));
  // A technical failure can append an address without throwing away the work ledger.
  const run = f.db.run(f.run.id);
  f.db.persistScan(f.id, {
    ...run,
    scan: {...run.scan, pendingUrls: [...run.scan.pendingUrls, p(8)]},
  });
  f.db.finish(f.id, f.run.id, 'interrupted', 'Network failure');
  const resumed = f.start();
  assert.equal(resumed.scan.pendingUrls.length, 151);
  assert.equal(resumed.scan.work.searches[0].processedUrls.length, 100);
  assert.equal(f.db.scanQueue(f.id, resumed.id, {offset: 100}).pendingUrls.at(-1), p(8));
});

test('progress without a page preserves the queue while falling back from an unsupported cutoff', (t) => {
  const f = fixture(t),
    run = f.db.run(f.run.id);
  f.db.putRun({
    ...run,
    scanPlan: {
      ...run.scanPlan,
      mode: 'incremental',
      cutoffAt: f.db.now(),
      boundary: {url: source, runId: run.id},
    },
  });
  const saved = f.save({
    pendingUrls: [p(2)],
    chronology: {
      newestFirst: true,
      evidence: 'Newest first',
      fromStart: true,
      pageComplete: true,
      allItemsDated: true,
      items: [{publishedAt: '2020-01-01', evidence: '2020-01-01'}],
    },
  });
  assert.deepEqual(saved.queue.pendingUrls, [p(2)]);
  assert.equal(saved.scanPlan.mode, 'full');
  assert.equal(saved.scanPlan.boundary, null);
  assert.throws(() => f.save({pendingUrls: ['javascript:alert(1)']}), /HTTP/);
  assert.throws(
    () => f.save({pendingUrls: [p(2)], processedUrls: [p(2)]}),
    /both pending and processed/,
  );
  assert.deepEqual(f.db.scanQueue(f.id, f.run.id).pendingUrls, [p(2)]);
});

// A resumed turn has no page of its own, and a closed search refuses to open one.
test('a single search closed by complete_scan_search finishes without a new evidence page', () => {
  const search = (status, completion) => ({
    id: 'default',
    status,
    completion,
    pendingUrls: [],
    processedUrls: ['https://board.test/jobs'],
  });
  const run = (s) => ({id: 'r', scan: {work: {activeSearchId: 'default', searches: [s]}}});
  const closed = run(search('completed', 'cutoff'));
  assert.equal(scanWorkVerified(closed), true);
  assert.equal(validateWorkCompletion(closed, {complete: true, pendingUrls: []}), 'cutoff');
  assert.equal(scanWorkVerified(run(search('pending'))), false);
});

test('a results page of another saved search is refused while a different search is active', () => {
  const search = (id, url, status = 'pending') => ({
    id,
    label: id,
    url,
    status,
    pendingUrls: [],
    processedUrls: [],
  });
  const run = {
    scan: {
      work: {
        activeSearchId: 'net',
        searches: [
          search('backend', 'https://board.test/jobs?q=Backend', 'completed'),
          search('net', 'https://board.test/jobs?q=.NET&remote=1'),
          search('csharp', 'https://board.test/jobs?q=C%23&remote=1'),
          search('remote', 'https://board.test/jobs/remote?q=C%23'),
        ],
      },
    },
  };
  // The active search, its later pages and unrelated addresses pass.
  assertActiveSearchUrl(run, 'https://board.test/jobs?q=.NET&remote=1');
  assertActiveSearchUrl(run, 'https://board.test/jobs?remote=1&q=.NET&cursor=AB%3D');
  assertActiveSearchUrl(run, 'https://other.test/jobs?q=C%23&remote=1');
  assertActiveSearchUrl(run, undefined);
  assert.throws(
    () => assertActiveSearchUrl(run, 'https://board.test/jobs?q=C%23&remote=1&cursor=XY'),
    /belongs to the saved search "csharp", but "net" is active/,
  );
  assert.throws(
    () => assertActiveSearchUrl(run, 'https://board.test/jobs?q=Backend&page=3'),
    /belongs to the completed search "backend"/,
  );
  // A different route is a different search.
  assert.equal(
    scanSearchForUrl(run.scan.work, 'https://board.test/jobs/remote?q=C%23&page=2').id,
    'remote',
  );
  // A single search has nothing to confuse.
  assertActiveSearchUrl(
    {scan: {work: {activeSearchId: 'net', searches: [run.scan.work.searches[1]]}}},
    'https://board.test/jobs?q=C%23&remote=1',
  );
});

test('closing an already completed search succeeds without rechecking its old page position', () => {
  const done = (id, page) => ({
    id,
    label: id,
    url: 'https://board.test/jobs?q=' + id,
    status: 'completed',
    completion: 'end',
    pendingUrls: [],
    processedUrls: [],
    // Saved in an earlier run, before its page cap was recorded.
    pageProgress: {currentPage: page, totalPages: 8, url: 'https://board.test/jobs?q=' + id},
  });
  const run = {
    id: 'new-run',
    scanPlan: {mode: 'incremental', ordering: 'recipe', pageCap: 5, boundary: null},
    scan: {work: {activeSearchId: 'b', searches: [done('a', 2), done('b', 5)]}},
  };
  const work = completeScanSearch(run, 'end', 'https://board.test/jobs?q=b');
  assert.equal(work.activeSearchId, 'b');
  assert.ok(work.searches.every((s) => s.status === 'completed'));
  assert.equal(validateWorkCompletion({...run, scan: {...run.scan, work}}, {}), 'end');

  // With a search left, the closed one hands over to it.
  const open = {...done('c', 0), status: 'pending', completion: undefined, pageProgress: null};
  const next = completeScanSearch(
    {...run, scan: {work: {...run.scan.work, searches: [...run.scan.work.searches, open]}}},
    'end',
    'https://board.test/jobs?q=b',
  );
  assert.equal(next.activeSearchId, 'c');
  // A completed search that still holds pending addresses is not skipped.
  const held = {...done('b', 5), pendingUrls: ['https://board.test/job/1']};
  assert.throws(
    () =>
      completeScanSearch(
        {...run, scan: {work: {activeSearchId: 'b', searches: [held]}}},
        'end',
        'https://board.test/jobs?q=b',
      ),
    /still pending/,
  );
});
