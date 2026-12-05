import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserTools} from '../app/browser/tools.mjs';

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
