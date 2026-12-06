import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserTools} from '../app/browser/tools.mjs';
import {outsideBrowserTurn, withBrowserTurn} from '../app/browser/tool-turn.mjs';

const bounded = () => {
  const browser = new BrowserTools('/unused');
  browser.stepMs = 20;
  browser.stepGraceMs = 20;
  browser.resets = [];
  browser.resetCandidate = async (id) => browser.resets.push(id);
  return browser;
};

test('a browser step that honours cancellation is stopped and frees the workspace queue', async () => {
  const browser = bounded(),
    worker = browser.forWorker('second');
  const stuck = browser.enqueue(
    'workspace',
    (signal) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  );
  const next = worker.enqueue('workspace', () => 'next step ran');
  await assert.rejects(stuck, {code: 'BROWSER_STEP_TIMEOUT', message: /was stopped/});
  assert.equal(await next, 'next step ran');
  assert.deepEqual(browser.resets, []);
});

test('a browser step that ignores cancellation drops the connection and frees the queue', async () => {
  const browser = bounded();
  const stuck = browser.enqueue('workspace', () => new Promise(() => {}));
  const next = browser.enqueue('workspace', () => 'next step ran');
  await assert.rejects(stuck, {code: 'BROWSER_STEP_TIMEOUT', message: /dropped the Chrome/});
  assert.equal(await next, 'next step ran');
  assert.deepEqual(browser.resets, ['workspace']);
});

test('a browser step inside the bound keeps its own result', async () => {
  const browser = bounded();
  browser.stepMs = 1000;
  assert.equal(await browser.enqueue('workspace', async () => 'done'), 'done');
  await assert.rejects(
    browser.enqueue('workspace', async () => {
      throw Error('own failure');
    }),
    /own failure/,
  );
  assert.deepEqual(browser.resets, []);
});

test('application steps go ahead of waiting scan steps; each lane keeps its order', async () => {
  const browser = new BrowserTools('/unused'),
    scan = browser.forWorker('scan'),
    apply = browser.forWorker('apply', () => true, {siteLane: 'apply'}),
    order = [];
  let release;
  const held = scan.enqueue('workspace', () => new Promise((resolve) => (release = resolve)));
  const steps = [
    scan.enqueue('workspace', () => order.push('scan 1')),
    scan.enqueue('workspace', () => order.push('scan 2')),
    apply.enqueue('workspace', () => order.push('apply 1')),
    apply.enqueue('workspace', () => order.push('apply 2')),
  ];
  assert.ok(browser.operations.has('workspace'));
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([held, ...steps]);
  assert.deepEqual(order, ['apply 1', 'apply 2', 'scan 1', 'scan 2']);
  await browser.waitForOperations('workspace');
  assert.equal(browser.operations.has('workspace'), false);
});

test('a page open waits for its site pace before it queues, not while it holds the queue', async () => {
  const browser = new BrowserTools('/unused'),
    paced = [],
    access = {pace: (url) => (paced.push(url), 30), status: () => null};
  browser.clients.set('workspace', {
    client: {siteAccessFor: () => access, tabs: new Map()},
  });
  browser.performCall = async (id, name, args, session, options) => options;
  let release;
  const held = browser.enqueue('workspace', () => new Promise((resolve) => (release = resolve)));
  const open = browser.call('workspace', 'browser_open_page', {url: 'https://example.org/job/1'});
  await new Promise((resolve) => setTimeout(resolve, 60));
  // The other step still holds the queue; the pace already ran beside it.
  assert.deepEqual(paced, ['https://example.org/job/1']);
  release();
  await held;
  assert.equal((await open).pacedUrl, 'https://example.org/job/1');
  // An address already open in a tab is left to Jev, which paces only a navigation.
  browser.clients.get('workspace').client.tabs.set('t', {
    page: {isClosed: () => false, url: () => 'https://example.org/job/1'},
  });
  assert.equal(
    (await browser.call('workspace', 'browser_open_page', {url: 'https://example.org/job/1'}))
      ?.pacedUrl,
    undefined,
  );
});

// One worker holds the queue until release(); the others line up behind it.
const holding = () => {
  const browser = new BrowserTools('/unused');
  let release;
  const held = browser
    .forWorker('holder')
    .enqueue('workspace', () => new Promise((resolve) => (release = resolve)));
  return {browser, held, release: () => release('held step ran')};
};

test('a tool call whose first step waits past its turn returns unrun', async () => {
  const {browser, held, release} = holding(),
    ran = [];
  const late = withBrowserTurn({queueUntil: Date.now() + 20}, () =>
    browser.forWorker('late').enqueue('workspace', () => ran.push('late')),
  );
  await assert.rejects(late, {code: 'BROWSER_BUSY', message: /did nothing on the page/});
  release();
  assert.equal(await held, 'held step ran');
  assert.deepEqual(ran, []);
});

test('a first step with nothing ahead of it runs after its turn passed', async () => {
  const browser = new BrowserTools('/unused');
  assert.equal(
    await withBrowserTurn({queueUntil: Date.now() - 1000}, () =>
      browser.enqueue('workspace', () => 'ran'),
    ),
    'ran',
  );
});

test('a repeated unrun call keeps its place ahead of later calls', async () => {
  const {browser, held, release} = holding(),
    late = browser.forWorker('late'),
    other = browser.forWorker('other'),
    order = [];
  await assert.rejects(
    withBrowserTurn({queueUntil: Date.now() + 10}, () =>
      late.enqueue('workspace', () => order.push('late')),
    ),
    {code: 'BROWSER_BUSY'},
  );
  const steps = [
    other.enqueue('workspace', () => order.push('other')),
    withBrowserTurn({queueUntil: Date.now() + 1000}, () =>
      late.enqueue('workspace', () => order.push('late')),
    ),
  ];
  release();
  await Promise.all([held, ...steps]);
  assert.deepEqual(order, ['late', 'other']);
});

test('the next step of a tool call that acted goes first and is not cut', async () => {
  const {browser, held, release} = holding(),
    order = [];
  const waiting = browser.forWorker('other').enqueue('workspace', () => order.push('other'));
  const turn = {queueUntil: Date.now() + 10, executed: true};
  const read = withBrowserTurn(turn, () =>
    browser.forWorker('actor').enqueue('workspace', () => order.push('read after action')),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  release();
  await Promise.all([held, waiting, read]);
  assert.deepEqual(order, ['read after action', 'other']);
});

test('work that outlives the tool call has no turn', async () => {
  const {browser, held, release} = holding();
  const background = withBrowserTurn({queueUntil: Date.now() + 10}, () =>
    outsideBrowserTurn(() => browser.forWorker('task').enqueue('workspace', () => 'task step')),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  release();
  await held;
  assert.equal(await background, 'task step');
});

test('a page open past its turn returns unrun at once and keeps its site slot for the repeat', async () => {
  const browser = new BrowserTools('/unused'),
    worker = browser.forWorker('opener');
  let slots = 0;
  const access = {pace: () => (++slots, 300), status: () => null};
  browser.clients.set('workspace', {client: {siteAccessFor: () => access, tabs: new Map()}});
  const open = (budget) =>
    withBrowserTurn({queueUntil: Date.now() + budget}, () =>
      worker.paceBeforeQueue('workspace', 'browser_open_page', {url: 'https://site.test/job'}),
    );
  const started = Date.now();
  await assert.rejects(open(20), {code: 'BROWSER_BUSY', message: /next page open is in/});
  assert.ok(Date.now() - started < 100, 'it does not wait for a slot it cannot use');
  await assert.rejects(open(20), {code: 'BROWSER_BUSY'});
  assert.equal(slots, 1, 'the repeat keeps the slot it took');
  assert.equal(await open(1000), 'https://site.test/job');
  assert.ok(Date.now() - started >= 250, 'the open waits for its slot');
  assert.equal(slots, 1);
});

// Steps that record when they run and finish when the test releases them.
const tracked = (browser) => {
  const log = [],
    open = new Set(),
    releases = new Map();
  let peak = 0;
  const step = (label, info = {}) =>
    browser.enqueue(
      'workspace',
      () =>
        new Promise((resolve) => {
          open.add(label);
          peak = Math.max(peak, open.size);
          log.push(`start ${label} with ${[...open].sort().join(',')}`);
          releases.set(label, () => {
            open.delete(label);
            resolve(label);
          });
        }),
      {info},
    );
  const release = async (label) => {
    releases.get(label)();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return {step, release, log, open, peak: () => peak};
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

test('steps on different tabs of different sites run at the same time', async () => {
  const t = tracked(new BrowserTools('/unused'));
  const steps = [
    t.step('a', {tabId: 'A', site: 'a.test'}),
    t.step('b', {tabId: 'B', site: 'b.test'}),
  ];
  await settled();
  assert.deepEqual([...t.open].sort(), ['a', 'b']);
  await t.release('a');
  await t.release('b');
  assert.deepEqual(await Promise.all(steps), ['a', 'b']);
});

test('a tab or a site runs one step at a time', async () => {
  const t = tracked(new BrowserTools('/unused'));
  const steps = [
    t.step('tab 1', {tabId: 'A', site: 'a.test'}),
    t.step('tab 2', {tabId: 'A', site: 'a.test'}),
    t.step('site', {tabId: 'B', site: 'a.test'}),
    t.step('other', {tabId: 'C', site: 'c.test'}),
  ];
  await settled();
  assert.deepEqual([...t.open].sort(), ['other', 'tab 1']);
  await t.release('tab 1');
  assert.equal(t.open.size, 2, 'the next step of the tab or site starts, not both');
  for (const label of [...t.open]) await t.release(label);
  for (const label of [...t.open]) await t.release(label);
  await Promise.all(steps);
  assert.equal(t.peak(), 2);
});

test('a step that must run alone waits for running steps and holds back the steps behind it', async () => {
  const t = tracked(new BrowserTools('/unused'));
  const steps = [
    t.step('a', {tabId: 'A', site: 'a.test'}),
    t.step('open page'),
    t.step('b', {tabId: 'B', site: 'b.test'}),
  ];
  await settled();
  assert.deepEqual([...t.open], ['a']);
  await t.release('a');
  assert.deepEqual([...t.open], ['open page']);
  await t.release('open page');
  assert.deepEqual([...t.open], ['b']);
  await t.release('b');
  await Promise.all(steps);
});

test('at most three steps run at the same time', async () => {
  const t = tracked(new BrowserTools('/unused'));
  const steps = ['a', 'b', 'c', 'd'].map((id) => t.step(id, {tabId: id, site: `${id}.test`}));
  await settled();
  assert.deepEqual([...t.open].sort(), ['a', 'b', 'c']);
  await t.release('b');
  assert.deepEqual([...t.open].sort(), ['a', 'c', 'd']);
  for (const id of ['a', 'c', 'd']) await t.release(id);
  await Promise.all(steps);
  assert.equal(t.peak(), 3);
});

// An agent's finish call ends the run inside its tool turn; the app's close
// pass for the run's tabs still waits for the busy browser instead of being dropped.
test('the close pass of a finished run waits for a busy browser past the agent turn', async () => {
  const {browser, held, release} = holding(),
    connection = {};
  browser.clients.set('workspace', connection);
  browser.connectedClient = async () => ({
    closeFinishedAutomationRunTabs: async (runIds) => ({closed: runIds, retained: []}),
  });
  const closing = withBrowserTurn({queueUntil: Date.now() + 20}, () =>
    browser.finishAutomationRun('workspace', {id: 'run', workerId: 'late'}, {closeTabs: true}),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  release();
  await held;
  assert.deepEqual(await closing, {closed: ['run'], retained: []});
});
