// @ts-check
import {taskRecordIds, recordScoredInTask} from './task-scope.mjs';
// Reconnect shutdowns and the former app-generated unreported scoring failure.
// User stops and actual tool/provider failures are never revived.
const shutdownMessages = new Set([
  'App closed.',
  'The app closed. Saved results are kept.',
  'The previous app session closed',
  // Stored by earlier versions.
  'Uygulama kapatıldı.',
  'Uygulama kapandı. Kaydedilen sonuçlar korunuyor.',
  'Önceki uygulama oturumu kapandı',
]);
// A verify task saved by an earlier version continues as the user's own
// direct application; verification is turned off.
const recoveredKind = (task) =>
  task.recordOperation === 'verify' ? 'execute' : task.recordOperation;
const recoveredRequest = (db, a, task) =>
  task.recordOperation === 'verify'
    ? {manual: true, revision: a.revision, direct: true, at: db.now()}
    : task.request;
export function recoverRecordOperations(db) {
  const queue = db.store.workspaces.tasks;
  for (const a of db.list()) {
    const latest = new Map();
    for (const task of queue.list(a.id))
      if (task.recordId && task.recordOperation && task.recordOperation !== 'contacts')
        for (const itemId of taskRecordIds(task)) latest.set(itemId, task);
    for (const task of new Set(latest.values())) {
      if (taskRecordIds(task).some((itemId) => latest.get(itemId)?.id !== task.id)) continue;
      if (task.stopRequested || task.toolFailure) continue;
      const unreportedScore =
        task.recordOperation === 'score' &&
        task.state === 'failed' &&
        [
          'The agent stopped without reporting a result. Check the agent screen.',
          'The agent session closed without reporting a result.',
          // Stored by earlier versions.
          'Agent sonuç bildirmeden durdu. Agent ekranını kontrol et.',
          'Agent oturumu sonuç bildirmeden kapandı.',
        ].includes(task.summary);
      if (unreportedScore) {
        if (
          task.request?.revision !== a.revision ||
          (task.scoreRecovery?.attempt ?? 0) >= 3 ||
          (!task.request?.manual && a.status !== 'enabled')
        )
          continue;
        const items = taskRecordIds(task).map((itemId) => db.result(a.id, itemId));
        if (items.some((item) => item.trial || !['found', 'prepared'].includes(item.status)))
          continue;
        const remaining = items.filter((item) => !recordScoredInTask(db, task, item));
        if (!remaining.length) {
          queue.finish(
            a.id,
            task.id,
            'completed',
            'All scores were saved; the completion state was corrected.',
          );
          continue;
        }
        queue.put({
          ...task,
          state: 'pending',
          workerId: null,
          completionState: null,
          summary: `Saved scores were kept; it will continue with the remaining ${remaining.length} records.`,
          recoveredAt: db.now(),
        });
        continue;
      }
      if (task.state !== 'interrupted' || !shutdownMessages.has(task.summary)) continue;
      const item = db.result(a.id, task.recordId);
      if (['completed', 'dismissed'].includes(item.status)) continue;
      const kind = recoveredKind(task),
        op = db.template(a.templateId).recordOperations?.[kind];
      if (!op) continue;
      queue.put({
        ...task,
        state: 'pending',
        workerId: null,
        completionState: null,
        recordOperation: kind,
        operation: op.id,
        capability: op.capability,
        request: recoveredRequest(db, a, task),
        // Submissions used to share the 'submit' lock; they lock their record now.
        lockKey: task.lockKey === 'submit' ? 'record:' + task.recordId : task.lockKey,
        summary: 'Left unfinished when the app closed. It will continue once the browser connects.',
        recoveredAt: db.now(),
      });
    }
  }
}

// Execute runs used to fail outright when the agent went idle or its session
// closed without finish_automation_run. They now get one idle nudge and one
// automatic requeue. A reservation that flipped the record to uncertain is
// sent again, even if that submits it twice.
function recordRunTask(db, id, runId) {
  let run;
  try {
    run = db.run(runId);
  } catch {
    return null;
  }
  if (run.recordOperation !== 'execute' || !run.taskId || run.stopRequested) return null;
  const task = db.store.workspaces.tasks.get(id, run.taskId);
  if (task.stopRequested || task.toolFailure) return null;
  return {run, task};
}
export function continueRecordRun(db, id, runId) {
  const s = recordRunTask(db, id, runId);
  if (!s || s.task.recordRecovery?.nudged === runId) return null;
  db.store.workspaces.tasks.put({
    ...s.task,
    recordRecovery: {...s.task.recordRecovery, nudged: runId},
  });
  return {
    message:
      'The assigned record task is still open. Continue from the current page and saved state. Do not repeat a submission or upload that already happened. When the task is done or blocked, call finish_automation_run.',
  };
}
export function unreportedRecordRun(db, id, runId, reason) {
  const s = recordRunTask(db, id, runId);
  if (!s) return null;
  const attempt = s.task.recordRecovery?.attempt ?? 0;
  if (attempt >= 1) return null;
  db.store.workspaces.tasks.put({
    ...s.task,
    recordRecovery: {...s.task.recordRecovery, attempt: attempt + 1, requeue: runId},
  });
  return {
    status: 'interrupted',
    summary:
      reason === 'idle'
        ? 'The agent stopped without reporting a result; the task will be retried once.'
        : 'The agent session closed without reporting a result; the task will be retried once.',
  };
}
// A record run that stopped on a shared site wait (rate limit, verification
// cooldown with a known end) before anything was reserved resumes after the
// wait, at most twice per task. Waits without an end need the user. The run's
// last browser step must have been stopped by the wait: a run that read the
// page after the wait and stopped for another reason needs the user instead.
const SITE_WAIT_REQUEUES = 2;
function siteWaitRequeue(run, task, item) {
  const wait = run.siteWait;
  return (
    ['blocked', 'failed'].includes(run.status) &&
    wait &&
    run.siteWaitBlocked &&
    !wait.exhausted &&
    Number.isFinite(wait.retryAt) &&
    !run.actionId &&
    (['found', 'prepared'].includes(item.status) ||
      (item.status === 'uncertain' && item.attemptRunId !== run.id)) &&
    (task.recordRecovery?.siteWaits ?? 0) < SITE_WAIT_REQUEUES
  );
}
export function requeueRecordRun(db, run) {
  if (run.recordOperation !== 'execute' || run.stopRequested || !run.taskId) return false;
  const id = run.automationId,
    queue = db.store.workspaces.tasks,
    a = db.get(id),
    task = queue.get(id, run.taskId);
  if (task.stopRequested || task.toolFailure) return false;
  const item = db.result(id, task.recordId);
  if (['completed', 'dismissed'].includes(item.status)) return false;
  if (siteWaitRequeue(run, task, item)) {
    queue.put({
      ...task,
      state: 'pending',
      workerId: null,
      completionState: null,
      retryAt: Math.max(run.siteWait.retryAt, db.now()) + 5000,
      recordRecovery: {
        ...task.recordRecovery,
        siteWaits: (task.recordRecovery?.siteWaits ?? 0) + 1,
      },
      summary: run.summary,
    });
    return true;
  }
  if (run.status !== 'interrupted' || task.recordRecovery?.requeue !== run.id) return false;
  const op = db.template(a.templateId).recordOperations?.execute;
  if (!op) return false;
  queue.put({
    ...task,
    state: 'pending',
    workerId: null,
    completionState: null,
    operation: op.id,
    capability: op.capability,
    retryAt: db.now() + 5000,
    recordRecovery: {...task.recordRecovery, requeue: false},
    summary: run.summary,
  });
  return true;
}
