import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceDatabase} from '../app/workspaces/database.mjs';
import {AutomationStore} from '../app/automation/store.mjs';
import {WebTasks} from '../app/automation/web-template.mjs';
import {scanFailureEvent} from '../app/system/scan-failure-report.mjs';

const source = 'https://listings.test/results';
function fixture(t) {
  const store = new WorkspaceDatabase(':memory:'),
    db = new AutomationStore(store),
    a = db.create('custom', {
      goal: 'Find every match',
      criteria: Object.fromEntries(
        db
          .template('custom')
          .fields.filter((f) => f.required)
          .map((f) => [f.id, 'Test criteria']),
      ),
      sources: [source],
    });
  db.review(a.id);
  const runtime = new WebTasks(db, {launch: async () => ({close: async () => {}})});
  t.after(async () => {
    await runtime.close();
    store.close();
  });
  return {db, id: a.id, runtime};
}
const report = (run) =>
  scanFailureEvent({...run, sourceUrl: source}, {release: '1.0.0', environment: 'test'});

test('a close failure after a finished run keeps its cause first and groups by it', (t) => {
  const f = fixture(t),
    run = f.db.begin(f.id, 'trial'),
    cause =
      'The agent app server stopped right after it started: stage initialize; stderr ERROR app_core::config failed';
  f.db.finish(f.id, run.id, 'failed', cause);
  const original = report(f.db.run(run.id));
  const shutdown = Error('Could not verify that the engine shut down; no new session was opened.');
  f.runtime.policy.closeFailed(f.id, run.id, shutdown);
  f.runtime.policy.closeFailed(f.id, run.id, shutdown);
  const closed = f.db.run(run.id);
  assert.equal(closed.status, 'failed');
  assert.equal(
    closed.summary,
    `${cause}. The session could not be closed: Could not verify that the engine shut down; no new session was opened.`,
  );
  const event = report(closed);
  assert.equal(event.tags.code, 'the agent app server stopped right after it started');
  assert.deepEqual(event.fingerprint, original.fingerprint);
});

test('a close failure of a running run or one without a summary names the close', (t) => {
  const f = fixture(t),
    run = f.db.begin(f.id, 'trial');
  f.runtime.policy.closeFailed(f.id, run.id, Error('x'.repeat(1000)));
  const closed = f.db.run(run.id);
  assert.equal(closed.status, 'failed');
  assert.match(closed.summary, /^The session could not be closed: x+$/);
  assert.ok(closed.summary.length < 400);
  assert.equal(report(closed).tags.code, 'the session could not be closed');
});

test('a close failure while finishing a running run keeps the cause it was ending for', (t) => {
  const f = fixture(t),
    run = f.db.begin(f.id, 'trial'),
    cause = 'The task message did not reach the agent; it stayed in the agent terminal.';
  f.runtime.policy.closeFailed(f.id, run.id, Error('Engine shutdown timed out.'), {
    status: 'failed',
    summary: cause,
  });
  const closed = f.db.run(run.id);
  assert.equal(closed.status, 'failed');
  assert.equal(
    closed.summary,
    `${cause} The session could not be closed: Engine shutdown timed out.`,
  );
  assert.equal(report(closed).tags.code, 'the task message did not reach the agent');
});
