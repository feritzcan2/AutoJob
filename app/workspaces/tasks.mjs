import {taskRecordIds, taskHasRecord} from '../records/task-scope.mjs';
import {randomUUID} from 'node:crypto';
const parse = (row) => (row ? JSON.parse(row.data) : null);
const active = ['running', 'reported', 'paused'];
const awaitingResume =
  "json_extract(data,'$.resumeSourceAfterAnswer') OR json_extract(data,'$.resumeRecordAfterAnswer')";
export class WorkspaceTasks {
  constructor(workspaces) {
    this.workspaces = workspaces;
    this.db = workspaces.db;
    this.sequence = 0;
    this.db.exec(`
  CREATE TABLE IF NOT EXISTS workspace_tasks(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,worker_id TEXT,state TEXT NOT NULL,lock_key TEXT,data TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_task_worker ON workspace_tasks(workspace_id,worker_id) WHERE state IN ('running','reported','paused');
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_task_lock ON workspace_tasks(workspace_id,lock_key) WHERE state IN ('running','reported','paused') AND lock_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workspace_tasks_owner ON workspace_tasks(workspace_id,state);
  CREATE INDEX IF NOT EXISTS workspace_tasks_batch ON workspace_tasks(workspace_id,json_extract(data,'$.batchId'));
  CREATE INDEX IF NOT EXISTS workspace_tasks_resume ON workspace_tasks(workspace_id) WHERE ${awaitingResume};
 `);
    // Submissions used to share one 'submit' lock and ran one at a time; each
    // now locks only its own record.
    this.db.exec(`
  UPDATE workspace_tasks SET lock_key='record:'||json_extract(data,'$.recordId'),data=json_set(data,'$.lockKey','record:'||json_extract(data,'$.recordId')) WHERE lock_key='submit' AND json_extract(data,'$.recordId') IS NOT NULL;
 `);
  }
  atomic(fn) {
    const name = 'workspace_task_' + ++this.sequence;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      this.db.exec('UPDATE workspace_tasks SET state=state WHERE 0');
      const result = fn();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    }
  }
  get(id, taskId) {
    const task = parse(
      this.db
        .prepare('SELECT data FROM workspace_tasks WHERE workspace_id=? AND id=?')
        .get(id, taskId),
    );
    if (!task) throw Error('The task does not belong to this workspace');
    return task;
  }
  list(id, {states, batchId, limit = -1, summary = false} = {}) {
    this.workspaces.get(id);
    if (states && !states.length) return [];
    const params = [id],
      where = ['workspace_id=?'];
    if (states) {
      where.push('state IN (' + states.map(() => '?').join(',') + ')');
      params.push(...states);
    }
    if (batchId) {
      where.push("json_extract(data,'$.batchId')=?");
      params.push(batchId);
    }
    params.push(limit);
    const select = summary
      ? "json_remove(data,'$.scan','$.scanPlan','$.continuation') AS data"
      : 'data';
    return this.db
      .prepare(
        `SELECT ${select} FROM workspace_tasks WHERE ${where.join(' AND ')} ORDER BY rowid ${limit > 0 ? 'DESC' : 'ASC'} LIMIT ?`,
      )
      .all(...params)
      .map(parse);
  }
  // Resume flags are sparse; the partial index avoids parsing completed history
  // every second. These are full tasks because callers may update them.
  resumptions(id) {
    this.workspaces.get(id);
    return this.db
      .prepare(
        `SELECT data FROM workspace_tasks WHERE workspace_id=? AND (${awaitingResume}) ORDER BY rowid`,
      )
      .all(id)
      .map(parse);
  }
  put(task) {
    const resolve = (id) =>
      this.workspaces.records.identities.resolve(task.workspaceId, id)?.id ?? id;
    if (task.recordId) {
      const recordId = resolve(task.recordId);
      task = {
        ...task,
        recordId,
        ...(task.lockKey === 'record:' + task.recordId ? {lockKey: 'record:' + recordId} : {}),
        ...(task.subject === task.recordId ? {subject: recordId} : {}),
      };
    }
    if (task.recordIds) task = {...task, recordIds: [...new Set(task.recordIds.map(resolve))]};
    this.db
      .prepare(
        'INSERT INTO workspace_tasks VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET worker_id=excluded.worker_id,state=excluded.state,lock_key=excluded.lock_key,data=excluded.data',
      )
      .run(
        task.id,
        task.workspaceId,
        task.workerId ?? null,
        task.state,
        task.lockKey ?? null,
        JSON.stringify(task),
      );
    return task;
  }
  enqueue(id, input) {
    return this.atomic(() => {
      this.workspaces.get(id);
      if (input.id) {
        const existing = this.db
          .prepare('SELECT workspace_id,data FROM workspace_tasks WHERE id=?')
          .get(input.id);
        if (existing) {
          if (existing.workspace_id !== id) throw Error('The task belongs to another workspace');
          return parse(existing);
        }
      }
      const task = {
        ...input,
        id: input.id ?? randomUUID(),
        workspaceId: id,
        workerId: null,
        state: 'pending',
        attempts: 0,
        dependsOn: input.dependsOn ?? [],
        createdAt: Date.now(),
      };
      for (const dependency of task.dependsOn) this.get(id, dependency);
      return this.put(task);
    });
  }
  claim(id, taskId, workerId = 'main') {
    return this.atomic(() => {
      const task = this.get(id, taskId);
      if (active.includes(task.state)) {
        if (task.workerId !== workerId) throw Error('The task is being handled by another worker.');
        return task;
      }
      if (task.state !== 'pending') throw Error('The task is not in a runnable state');
      if (task.dependsOn.some((parent) => this.get(id, parent).state !== 'completed'))
        throw Error('The task’s previous steps are not complete');
      const canonical = (recordId) =>
        this.workspaces.records.identities.resolve(id, recordId)?.id ?? recordId;
      // A cover letter writer only reads the listing in its own tab, so it
      // starts while the record's application task still holds the form. A
      // contact search works on LinkedIn in its own tab beside any record task.
      const beside = (t) =>
        (task.recordOperation === 'cover_letter' && t.recordOperation === 'execute') ||
        (task.recordOperation === 'contacts') !== (t.recordOperation === 'contacts');
      if (
        this.list(id, {states: active}).some(
          (t) =>
            t.workerId === workerId ||
            (task.lockKey && t.lockKey === task.lockKey) ||
            (!beside(t) &&
              taskRecordIds(task).some((recordId) =>
                taskRecordIds(t).some((other) => canonical(other) === canonical(recordId)),
              )),
        )
      )
        throw Error('The task is being handled by another worker.');
      return this.put({
        ...task,
        state: 'running',
        workerId,
        attempts: task.attempts + 1,
        startedAt: Date.now(),
      });
    });
  }
  finish(id, taskId, state = 'completed', summary = '') {
    if (!['completed', 'partial', 'blocked', 'failed', 'interrupted', 'cancelled'].includes(state))
      throw Error('Invalid task result');
    const task = this.get(id, taskId);
    return this.put({...task, state, summary, finishedAt: Date.now()});
  }
  // Capability adapters supply domain payloads; the queue only handles ownership,
  // resource keys, execution state and durable results.
  sync(id, workerId, input) {
    return this.atomic(() => {
      for (const previous of this.list(id, {states: active}).filter(
        (t) => t.workerId === workerId && t.id !== input?.id,
      ))
        this.finish(
          id,
          previous.id,
          previous.result?.state ?? 'interrupted',
          previous.result?.summary ?? 'Task ended',
        );
      if (!input) return;
      let current = this.enqueue(id, input);
      if (!active.includes(current.state) && current.state !== 'pending')
        current = this.put({...current, state: 'pending'});
      current = this.claim(id, input.id, workerId);
      return this.put({...current, ...input, workspaceId: id, workerId});
    });
  }
}
