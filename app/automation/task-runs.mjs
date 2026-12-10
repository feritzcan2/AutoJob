import {workerKey} from './worker-key.mjs';
import {providerLimitAttention} from '../agents/provider-limit.mjs';
// The last lines of an agent terminal screen, enough to show a provider prompt.
export const lastScreenLines = (screen) =>
  String(screen ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-8)
    .join('\n');
// The app's own /compact ends the agent's turn, so every task kind needs a nudge.
const COMPACTED_CONTINUATION =
  'The app compacted this conversation; the same task is still open. Continue from the current page and saved state. Do not repeat a submission or upload that already happened. When the task is done or blocked, call finish_automation_run.';
// Shared provider task lifecycle; policies validate durable domain outcomes.
export class TaskRuns {
  constructor(
    policy,
    {launch, changed = () => {}, now = () => Date.now(), concurrency = Infinity} = {},
  ) {
    Object.assign(this, {policy, launch, changed, now, concurrency});
    this.active = new Map();
    this.closed = false;
    policy.recover();
  }
  slots(id) {
    return [...this.active.values()].filter((s) => s.id === id);
  }
  get capacityUsed() {
    return [...this.active.values()].filter((s) => !this.policy.separateCapacity?.(s.workerId))
      .length;
  }
  slot(id, runId) {
    return runId ? this.slots(id).find((s) => s.run.id === runId) : this.active.get(id);
  }
  async tick() {
    if (this.closed) return;
    for (const id of this.policy.due(this.now())) {
      if (this.capacityUsed >= this.concurrency) break;
      if (!this.active.has(id)) void this.start(id).catch(() => {});
    }
  }
  async start(id, input, workerId = 'main') {
    const key = workerKey(id, workerId);
    if (this.closed) throw Error('The app is closing');
    if (this.active.has(key)) throw Error('This worker’s task is already running');
    if (!this.policy.separateCapacity?.(workerId) && this.capacityUsed >= this.concurrency)
      throw Error(`At most ${this.concurrency} tasks can run at the same time`);
    const run = this.policy.begin(id, input, workerId),
      task = this.policy.config(id),
      slot = {
        id,
        key,
        workerId,
        run,
        worker: null,
        controller: new AbortController(),
        finishing: false,
        ready: null,
      };
    this.active.set(key, slot);
    this.changed(id);
    if (!run.interactive && Number.isFinite(task.timeoutMinutes) && task.timeoutMinutes > 0)
      slot.timer = setTimeout(() => {
        void this.finish(
          id,
          'timeout',
          'The round timed out. Check the result to continue.',
          workerId,
        ).catch(() => {});
      }, task.timeoutMinutes * 60000);
    slot.ready = Promise.resolve().then(() =>
      this.launch(run, task, (event) => this.event(id, event, run.id), slot.controller.signal),
    );
    try {
      slot.worker = await slot.ready;
      this.watchDelivery(slot);
      return run;
    } catch (error) {
      if (!slot.finishing) await this.finish(id, 'failed', error.message, workerId);
      // Every other task would fail the same way: stop the workspace once.
      if (error.code === 'agent_missing') this.agentMissing?.(id, error);
      throw error;
    }
  }
  async unreported(slot, reason) {
    if (slot.unreportedPending) {
      if (reason === 'exit') slot.unreportedExit = true;
      return;
    }
    slot.unreportedPending = true;
    try {
      return await this.handleUnreported(slot, reason);
    } finally {
      slot.unreportedPending = false;
      if (slot.unreportedExit) {
        delete slot.unreportedExit;
        if (!slot.finishing && !this.closed) void this.unreported(slot, 'exit');
      }
    }
  }
  async handleUnreported(slot, reason) {
    if (slot.finishing || slot.completionRequested || this.closed) return;
    if (slot.run.usageLimit) {
      if (reason !== 'exit') return;
      slot.run = {
        ...this.policy.run(slot.run.id),
        usageLimit: {...slot.run.usageLimit, automaticResume: false},
      };
      this.policy.save(slot.run);
      const issue = providerLimitAttention(slot.run.usageLimit);
      return this.finish(
        slot.id,
        'blocked',
        `${issue.title}. ${issue.detail} The agent session closed.`,
        slot.workerId,
      ).catch(() => {});
    }
    if (reason === 'idle' && slot.worker?.message) {
      const continuation = this.policy.continueIdle?.(slot.id, slot.run.id);
      const message =
        (typeof continuation === 'string' ? continuation : continuation?.message) ||
        (slot.compacted ? COMPACTED_CONTINUATION : null);
      if (message && (!slot.idleContinuation || continuation?.repeat === true)) {
        slot.idleContinuation = true;
        slot.compacted = false;
        try {
          await slot.worker.message(message);
          if (
            !slot.finishing &&
            !slot.completionRequested &&
            this.active.get(slot.key) === slot &&
            !this.closed
          )
            this.watchIdle(slot);
          return;
        } catch {
          /* A failed delivery follows the ordinary durable recovery path. */
        }
        if (
          slot.finishing ||
          slot.completionRequested ||
          this.active.get(slot.key) !== slot ||
          this.closed
        )
          return;
      }
    }
    const outcome = this.policy.unreported?.(slot.id, slot.run.id, reason) ?? {
      status: 'failed',
      summary:
        reason === 'idle'
          ? 'The agent stopped without reporting a result. Check the agent screen.'
          : 'The agent session closed without reporting a result.',
    };
    return this.finish(slot.id, outcome.status, outcome.summary, slot.workerId).catch(() => {});
  }
  watchIdle(slot) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (
        slot.finishing ||
        slot.completionRequested ||
        slot.run.interactive ||
        slot.run.usageLimit ||
        this.closed
      )
        return;
      // Compaction events may be consumed by the provider session layer. Check
      // the live session as well as the last state delivered to this task.
      if (slot.worker?.isBusy?.()) {
        this.watchIdle(slot);
        return;
      }
      const state = slot.worker?.state?.() ?? slot.run.state;
      if (state !== 'Idle') return;
      void this.unreported(slot, 'idle');
    }, this.policy.idleGraceMs ?? 2000);
  }
  event(id, event, runId) {
    const slot = this.slot(id, runId);
    if (!slot || slot.finishing) return;
    if (event.event === 'provider_error' && !slot.completionRequested) {
      const summary = event.summary || 'The model provider could not complete the request.';
      slot.run = {
        ...this.policy.run(slot.run.id),
        state: 'Error',
        stop: {kind: 'technical', evidence: summary},
      };
      this.policy.save(slot.run);
      void this.finish(id, 'failed', summary, slot.workerId).catch(() => {});
      return;
    }
    if (event.event === 'usage_limit') {
      slot.run = {...this.policy.run(slot.run.id), usageLimit: event.usageLimit ?? null};
      clearTimeout(slot.idleTimer);
      this.policy.save(slot.run);
      this.changed(id);
      if (
        !slot.run.usageLimit &&
        slot.run.state === 'Idle' &&
        slot.seenWorking &&
        !slot.completionRequested &&
        !slot.run.interactive
      )
        this.watchIdle(slot);
    }
    if (event.event === 'state') {
      const state = String(event.state).replace(/^Some\((.*)\)$/, '$1');
      slot.run = {...this.policy.run(slot.run.id), state};
      if (['Working', 'Compacting'].includes(state)) {
        slot.seenWorking = true;
        clearTimeout(slot.deliveryTimer);
        delete slot.run.undelivered;
      }
      // A native /compact ends the agent's turn. That stop is the app's own,
      // so the next idle may send the continuation again.
      if (event.compacted) {
        slot.idleContinuation = false;
        slot.compacted = true;
      }
      clearTimeout(slot.idleTimer);
      if (slot.run.interactive && slot.seenWorking && ['Working', 'Idle'].includes(state))
        slot.run.awaitingMessage = state === 'Idle';
      if (
        state === 'Idle' &&
        slot.seenWorking &&
        !slot.completionRequested &&
        !slot.run.interactive &&
        !slot.run.usageLimit
      )
        this.watchIdle(slot);
      this.policy.save(slot.run);
      this.changed(id);
    }
    if (
      event.event === 'delivery' &&
      /^Some\((Blocked|Failed|RequiresUserResubmit)\)$/.test(String(event.state))
    )
      this.undelivered(slot);
    // The engine pressed Enter again and the provider still did not take the
    // message. A worker round cannot continue without it, so end the round.
    if (event.event === 'delivery_failed') {
      // Other text the provider took in place of the message also started a turn.
      if (slot.run.interactive) this.undelivered(slot, {replaced: Boolean(event.replaced)});
      else if (!slot.completionRequested) {
        slot.run = {
          ...this.policy.run(slot.run.id),
          deliveryFailure: {
            state: String(event.state),
            screen: lastScreenLines(event.screen),
          },
        };
        this.policy.save(slot.run);
        void this.finish(
          id,
          'failed',
          event.replaced
            ? 'The task message did not reach the agent; the agent received other text in its place.'
            : 'The task message did not reach the agent; it stayed in the agent terminal without being submitted.',
          slot.workerId,
        ).catch(() => {});
      }
    }
    if (['eof', 'engine_exit'].includes(event.event) && !slot.completionRequested) {
      // A session that closes before it ever worked is a provider problem
      // (sign-in, a first-run prompt, a startup error): keep what it showed.
      const screen = slot.seenWorking ? '' : lastScreenLines(event.screen);
      if (screen) {
        slot.run = {...this.policy.run(slot.run.id), agentScreen: screen};
        this.policy.save(slot.run);
      }
      void this.unreported(slot, 'exit');
    }
  }
  // A chat turn must show the agent working. Input that never reached the
  // provider would otherwise leave the chat waiting for a reply forever.
  watchDelivery(slot) {
    clearTimeout(slot.deliveryTimer);
    if (!slot.run.interactive) return;
    slot.deliveryTimer = setTimeout(
      () => this.undelivered(slot),
      this.policy.deliveryGraceMs ?? 90000,
    );
  }
  undelivered(slot, {replaced = false} = {}) {
    clearTimeout(slot.deliveryTimer);
    if (
      slot.finishing ||
      this.closed ||
      this.active.get(slot.key) !== slot ||
      (!replaced && (slot.seenWorking || slot.worker?.isBusy?.()))
    )
      return;
    const run = this.policy.run(slot.run.id);
    if (!run.interactive || (run.awaitingMessage && !replaced) || run.usageLimit) return;
    // A provider prompt in the terminal holds the input; the user answers it there.
    if (!replaced && ['Working', 'Compacting', 'AwaitingInput'].includes(run.state)) {
      if (run.state === 'AwaitingInput') this.watchDelivery(slot);
      return;
    }
    slot.run = {
      ...run,
      awaitingMessage: true,
      undelivered: {at: this.now(), messageId: run.messageId ?? null},
    };
    this.policy.save(slot.run);
    this.changed(slot.id);
  }
  interactive(id) {
    const slot = this.active.get(id);
    if (!slot || slot.finishing) throw Error('No active task found');
    slot.run = {...this.policy.run(slot.run.id), interactive: true};
    slot.completionRequested = false;
    clearTimeout(slot.timer);
    clearTimeout(slot.idleTimer);
    clearTimeout(slot.completionTimer);
    this.policy.save(slot.run);
    this.changed(id);
    return slot;
  }
  complete(id, runId, status, summary, {goalReached = false} = {}) {
    const slot = this.slot(id, runId);
    if (!slot || slot.finishing || slot.completionRequested) throw Error('No active run found');
    if (slot.run.interactive) {
      slot.run = {...this.policy.run(runId), summary, lastResult: status, awaitingMessage: true};
      clearTimeout(slot.idleTimer);
      this.policy.save(slot.run);
      this.changed(id);
      return {saved: true, conversationOpen: true, awaitingMessage: true};
    }
    const result = this.policy.report?.(id, runId, status, summary, goalReached);
    slot.completionRequested = true;
    clearTimeout(slot.idleTimer);
    if (result) slot.run = result;
    else {
      slot.run.summary = summary;
      this.policy.save(slot.run);
    }
    this.changed(id);
    slot.completionTimer = setTimeout(() => {
      if (!slot.run.interactive)
        void this.finish(
          id,
          result?.status ?? status,
          result?.summary ?? summary,
          slot.workerId,
        ).catch(() => {});
    }, 150);
    return {saved: true, status: result?.status ?? status, stop: true};
  }
  finish(id, status = 'interrupted', summary = 'Stopped by the user.', workerId = 'main') {
    const slot = this.active.get(workerKey(id, workerId));
    if (!slot) return Promise.resolve();
    if (slot.finishing) return slot.finishPromise;
    slot.finishing = true;
    clearTimeout(slot.timer);
    clearTimeout(slot.idleTimer);
    clearTimeout(slot.completionTimer);
    clearTimeout(slot.deliveryTimer);
    slot.controller.abort();
    slot.finishPromise = (async () => {
      try {
        const worker = slot.worker ?? (await slot.ready?.catch(() => null));
        await worker?.close();
      } catch (error) {
        this.policy.closeFailed?.(id, slot.run.id, error, {status, summary});
        slot.finishing = false;
        this.changed(id);
        throw error;
      }
      this.policy.finish(id, slot.run.id, status, summary);
      try {
        await this.policy.afterFinish?.(id, slot.run.id);
      } catch (error) {
        console.warn('Could not clean up task tabs:', error);
      }
      this.active.delete(slot.key);
      this.changed(id);
    })();
    return slot.finishPromise;
  }
  async close() {
    this.closed = true;
    await Promise.all(
      [...this.active.values()].map((s) =>
        this.finish(s.id, 'interrupted', 'App closed.', s.workerId),
      ),
    );
  }
}
