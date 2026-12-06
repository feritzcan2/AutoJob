import {checkSourceBrowser, sourceCheckOwner} from '../sources/browser-check.mjs';
import {BrowserConnections, browserWaitResult} from './connection.mjs';
import path from 'node:path';
import {mkdir} from 'node:fs/promises';
import {JevBrowser, TAB_TOOLS} from '../jev/browser.mjs';
import {jevTools} from '../jev/tools.mjs';
import {pressBrowserTarget} from './target.mjs';
import {APPLY_LANE, CONTACTS_LANE, siteKey} from './site-access.mjs';
import {setTimeout as pause} from 'node:timers/promises';
import {BrowserBusyError, currentBrowserTurn, outsideBrowserTurn} from './tool-turn.mjs';
import {logStep} from './tab-log.mjs';

// One browser step holds the workspace queue, so every worker of the workspace
// waits behind it. A step past this bound is cancelled; one that ignores the
// cancellation drops the Chrome connection so the queue moves on.
const STEP_MS = 5 * 60000,
  STEP_GRACE_MS = 15000;
// Steps of application and contact tasks go ahead of waiting scan steps. They
// come one per agent turn, so scans still get the browser between them, while
// each form field no longer waits behind scan page loads.
const PRIORITY_LANES = new Set([APPLY_LANE, CONTACTS_LANE]);
// Steps on different tabs of different sites run at the same time, at most
// this many; a step on another tool waits until it can run alone.
const PARALLEL_STEPS = 3;
// How long a call that returned unrun keeps its place for the agent's repeat,
// and a page open its site slot.
const BOUNCE_MEMORY_MS = 10 * 60000,
  PACE_SLOT_MEMORY_MS = 2 * 60000;

// Every workspace uses one Jev-managed Chrome connection shared by its workers.
export class BrowserTools {
  constructor(directory, jevOptionsForCandidate = () => ({})) {
    this.directory = directory;
    this.jevOptionsForCandidate = jevOptionsForCandidate;
    this.stepMs = STEP_MS;
    this.stepGraceMs = STEP_GRACE_MS;
    this.clients = new Map();
    // Per workspace: a promise that settles when its queue is empty.
    this.operations = new Map();
    this.queues = new Map();
    // Per workspace and worker: when the call that last returned unrun first
    // asked for the browser. The repeated call queues from that time.
    this.bounced = new Map();
    // Per workspace, worker and address: the site slot a page open took.
    this.paceSlots = new Map();
    this.connectionKeys = new Map();
    this.connections = new BrowserConnections({
      connect: async (id) => {
        const {client} = await this.connect(id);
        await client.context();
        // Not awaited: the hook queues browser work behind this connection.
        void this.onConnected?.(id)?.catch?.(() => {});
      },
      changed: (id, state) => this.onStatus?.(id, state),
    });
  }
  forWorker(workerId = 'main', isActive = () => true, {signal, siteLane} = {}) {
    const scoped = Object.create(this);
    scoped.siteLane = siteLane;
    scoped.workerId = workerId;
    scoped.isActive = isActive;
    scoped.signal = signal;
    return scoped;
  }
  options(id) {
    return this.jevOptionsForCandidate(id, this.workerId ?? 'main');
  }
  status(id) {
    const options = this.options(id),
      key = JSON.stringify([options.profile?.directory, options.connection]);
    if (this.connectionKeys.get(id) !== key) {
      this.connectionKeys.set(id, key);
      this.connections.reset(id);
    }
    return this.connections.status(id);
  }
  prepare(id, options) {
    this.status(id);
    return this.connections.prepare(id, options);
  }
  waiting(id) {
    const state = this.status(id);
    return !state.ready && state.state !== 'idle';
  }
  // closeTabs closes the workspace's Chrome tabs and window too (a deleted
  // workspace); otherwise they stay for the next connection to restore.
  async resetCandidate(id, {closeTabs = false} = {}) {
    this.connections.reset(id);
    const previous = this.clients.get(id);
    this.clients.delete(id);
    this.connectionKeys.delete(id);
    if (previous) {
      const connected = await previous.pending.catch(() => null);
      if (connected) await connected.client.close({closeTabs});
    }
  }
  async connect(candidateId) {
    const options = this.options(candidateId),
      key = JSON.stringify({profile: options.profile?.directory, connection: options.connection});
    const previous = this.clients.get(candidateId);
    if (previous?.key === key) return previous.pending;
    if (previous)
      try {
        await (await previous.pending).client.close();
      } catch {}
    const connection = {key};
    const pending = this.open(candidateId, options)
      .then((value) => {
        connection.client = value.client;
        return value;
      })
      .catch((error) => {
        if (this.clients.get(candidateId) === connection) this.clients.delete(candidateId);
        throw error;
      });
    connection.pending = pending;
    this.clients.set(candidateId, connection);
    return pending;
  }
  async open(candidateId, options = {}) {
    const base = this.directoryFor?.(candidateId) ?? this.directory;
    const directory = path.join(base, 'browsers', candidateId);
    const workspace =
      this.workspaceFor?.(candidateId) ?? path.join(base, 'candidates', candidateId);
    await mkdir(workspace, {recursive: true, mode: 0o700});
    await mkdir(directory, {recursive: true, mode: 0o700});
    return {
      client: new JevBrowser(path.join(directory, 'jev-profile'), {
        ...options,
        siteAccess: this.siteAccess,
        workspace,
        workspaceId: candidateId,
        onDisconnect: (reason) => this.connections.disconnected(candidateId, reason),
        onTabsClosed: (ids) => {
          if (!this.closed) return this.onTabsClosed?.(candidateId, ids);
        },
      }),
      tools: jevTools,
      directory,
      workspace,
    };
  }
  async tools() {
    return jevTools;
  }
  async call(candidateId, name, args, sessionId, options) {
    const pacedUrl = await this.paceBeforeQueue(candidateId, name, args, options),
      step = {tool: name, ...this.tabScope(candidateId, name, args)};
    const result = this.enqueue(
      candidateId,
      (signal) =>
        this.performCall(
          candidateId,
          name,
          args,
          sessionId,
          pacedUrl ? {...options, pacedUrl} : options,
          signal,
          step,
        ),
      {info: step},
    );
    // A page open that returned unrun keeps its site slot for the repeat.
    if (pacedUrl)
      result.then(
        () => this.paceSlots.delete(this.paceKey(candidateId, pacedUrl)),
        (error) => {
          if (error?.code !== 'BROWSER_BUSY')
            this.paceSlots.delete(this.paceKey(candidateId, pacedUrl));
        },
      );
    return result;
  }
  // The tab and site a step works on, when it works on one tab only.
  tabScope(candidateId, name, args) {
    if (!(TAB_TOOLS.has(name) || name === 'browser_target_press') || !args?.tabId) return {};
    const slot = this.clients.get(candidateId)?.client?.tabs?.get(args.tabId);
    if (!slot || slot.page.isClosed()) return {};
    let site = null;
    try {
      site = /^https?:/.test(slot.page.url()) ? siteKey(slot.page.url()) : null;
    } catch {}
    return {tabId: args.tabId, site};
  }
  paceKey(candidateId, url) {
    return `${candidateId}/${this.workerId ?? 'main'}/${url}`;
  }
  // A page open waits for its site's pace before it queues, so the other
  // workers of the workspace do not wait through that gap. Returns the address
  // whose slot was taken; Jev then skips its own pace for that navigation.
  // An address already open in a tab may not navigate at all and is paced by
  // Jev if it does.
  async paceBeforeQueue(candidateId, name, args, options = {}) {
    if (name !== 'browser_open_page' || !args?.url || options.automationResumeRecord) return null;
    const client = this.clients.get(candidateId)?.client;
    let url;
    try {
      url = new URL(args.url).toString();
    } catch {
      return null;
    }
    const access = client?.siteAccessFor?.(this.siteLane);
    if (
      !access?.pace ||
      access.status?.(url)?.waiting ||
      [...(client.tabs?.values() ?? [])].some((s) => !s.page.isClosed() && s.page.url() === url)
    )
      return null;
    // A repeat of a page open that returned unrun uses the slot it already
    // took; a new slot each time would push it, and the site's other opens,
    // further back.
    const key = this.paceKey(candidateId, url),
      held = this.paceSlots.get(key),
      slot =
        held !== undefined && held > Date.now() - PACE_SLOT_MEMORY_MS
          ? held
          : Date.now() + access.pace(url);
    this.paceSlots.set(key, slot);
    const gap = slot - Date.now(),
      turn = currentBrowserTurn();
    // A slot past the agent's patience returns unrun at once and stays kept.
    if (turn?.queueUntil && !turn.executed && Date.now() + gap > turn.queueUntil) {
      logStep('not_run', {
        workspace: candidateId,
        worker: this.workerId ?? 'main',
        tool: name,
        paceMs: gap,
      });
      throw new BrowserBusyError(gap, 'site');
    }
    if (gap > 0) await pause(gap, undefined, this.signal ? {signal: this.signal} : undefined);
    return url;
  }
  async enqueue(candidateId, run, {checkActive = true, info = {}} = {}) {
    let queue = this.queues.get(candidateId);
    if (!queue) {
      queue = {waiting: [], active: new Set()};
      queue.idle = new Promise((resolve) => (queue.drained = resolve));
      this.queues.set(candidateId, queue);
      this.operations.set(candidateId, queue.idle);
    }
    const turn = currentBrowserTurn(),
      key = `${candidateId}/${this.workerId ?? 'main'}`,
      queuedAt = Date.now(),
      held = this.bounced.get(key);
    const result = new Promise((resolve, reject) => {
      let timer;
      const step = {
        tabId: info.tabId ?? null,
        site: info.site ?? null,
        // The next step of a tool call that already acted, then the priority
        // lanes, then the rest; a repeated unrun call queues from its first try.
        rank: turn?.executed ? 0 : PRIORITY_LANES.has(this.siteLane) ? 1 : 2,
        since: held !== undefined && queuedAt - held < BOUNCE_MEMORY_MS ? held : queuedAt,
        resolve,
        reject,
        start: async () => {
          clearTimeout(timer);
          this.bounced.delete(key);
          if (turn) turn.executed = true;
          if (checkActive && this.isActive && !this.isActive())
            throw Error('The worker session has closed.');
          const started = Date.now(),
            entry = {
              workspace: candidateId,
              worker: this.workerId ?? 'main',
              tool: info.tool ?? null,
              waitMs: started - queuedAt,
              behind: queue.waiting.length,
            };
          try {
            const value = await this.bounded(candidateId, run);
            logStep('step', {...entry, ms: Date.now() - started, phases: info.phases});
            return value;
          } catch (error) {
            logStep('step', {
              ...entry,
              ms: Date.now() - started,
              phases: info.phases,
              error: error?.code ?? 'error',
            });
            throw error;
          }
        },
      };
      const at = queue.waiting.findIndex(
        (s) => s.rank > step.rank || (s.rank === step.rank && s.since > step.since),
      );
      if (at < 0) queue.waiting.push(step);
      else queue.waiting.splice(at, 0, step);
      // A first step still waiting when the agent's client would give up on the
      // call leaves the queue unrun. A step with nothing ahead of it starts first.
      if (turn?.queueUntil && !turn.executed)
        timer = setTimeout(
          () => {
            const index = queue.waiting.indexOf(step);
            if (index < 0) return;
            queue.waiting.splice(index, 1);
            this.bounced.set(key, step.since);
            logStep('not_run', {
              workspace: candidateId,
              worker: this.workerId ?? 'main',
              tool: info.tool ?? null,
              waitMs: Date.now() - queuedAt,
            });
            reject(new BrowserBusyError(Date.now() - queuedAt));
          },
          Math.max(0, turn.queueUntil - queuedAt),
        );
    });
    void this.drain(candidateId, queue);
    return result;
  }
  // Starts every waiting step that may run now, in queue order. A step that
  // must run alone and cannot start yet holds back the steps behind it.
  drain(candidateId, queue) {
    for (let i = 0; i < queue.waiting.length;) {
      const step = queue.waiting[i];
      if (!this.mayStart(queue, step)) {
        if (!step.tabId) break;
        i++;
        continue;
      }
      queue.waiting.splice(i, 1);
      queue.active.add(step);
      Promise.resolve()
        .then(step.start)
        .then(step.resolve, step.reject)
        .finally(() => {
          queue.active.delete(step);
          if (queue.waiting.length || queue.active.size) return this.drain(candidateId, queue);
          if (this.queues.get(candidateId) === queue) {
            this.queues.delete(candidateId);
            this.operations.delete(candidateId);
          }
          queue.drained();
        });
    }
  }
  mayStart(queue, step) {
    if (!queue.active.size) return true;
    if (!step.tabId || queue.active.size >= (this.parallelSteps ?? PARALLEL_STEPS)) return false;
    return [...queue.active].every(
      (other) =>
        other.tabId && other.tabId !== step.tabId && (!step.site || other.site !== step.site),
    );
  }
  async bounded(candidateId, run) {
    const step = new AbortController(),
      minutes = this.stepMs / 60000;
    let cancel, drop;
    const expired = new Promise((_, reject) => {
      cancel = setTimeout(() => {
        step.abort(
          Object.assign(
            Error(
              `The browser step did not finish within ${minutes} minutes and was stopped. Report it as a technical blocker; do not repeat an action whose result is uncertain.`,
            ),
            {code: 'BROWSER_STEP_TIMEOUT'},
          ),
        );
        drop = setTimeout(() => {
          this.resetCandidate(candidateId).catch(() => {});
          reject(
            Object.assign(
              Error(
                `The browser step did not finish within ${minutes} minutes and ignored cancellation, so the app dropped the Chrome connection; the next step reconnects. Report it as a technical blocker; do not repeat an action whose result is uncertain.`,
              ),
              {code: 'BROWSER_STEP_TIMEOUT'},
            ),
          );
        }, this.stepGraceMs);
      }, this.stepMs);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => run(step.signal)), expired]);
    } finally {
      clearTimeout(cancel);
      clearTimeout(drop);
    }
  }
  async waitForOperations(candidateId) {
    await this.operations.get(candidateId)?.catch(() => {});
  }
  async performCall(
    candidateId,
    name,
    args,
    sessionId,
    {
      automationTabKey,
      automationWorkspaceId,
      automationSourceUrl,
      automationSourceUrls,
      automationPreferredTabId,
      automationFreshTab,
      automationResumeRecord,
      pacedUrl,
      documentObservation,
    } = {},
    stepSignal,
    step = {},
  ) {
    if (!this.prepare(candidateId).ready)
      return {content: [{type: 'text', text: JSON.stringify(browserWaitResult())}]};
    const {client} = await this.connect(candidateId);
    if (this.isActive && !this.isActive()) throw Error('The worker session has closed.');
    if (name === 'browser_target_press') {
      const url = client.tab(args.tabId).page.url();
      try {
        const token = /^https?:/.test(url)
          ? (
              client.siteAccessFor?.(this.siteLane) ?? this.siteAccess?.forLane(this.siteLane)
            )?.assertAction(url)
          : null;
        if (token) client.tab(args.tabId).accessProbe = {url, token};
      } catch (error) {
        if (error.code !== 'SITE_WAIT') throw error;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status: 'site_wait',
                url,
                tabId: args.tabId,
                siteWait: error.wait,
                text: error.message,
                message: error.message,
                executed: false,
              }),
            },
          ],
        };
      }
      const press = () => pressBrowserTarget(client, true, args, sessionId);
      return client.inCall
        ? await client.inCall(
            {
              signal: AbortSignal.any([this.signal, stepSignal].filter(Boolean)),
              siteLane: this.siteLane,
            },
            press,
          )
        : await press();
    }
    if (!jevTools.some((t) => t.name === name)) throw Error('Unknown browser tool');
    let result;
    try {
      step.phases = {};
      result = await client.callTool({name, arguments: args}, sessionId, {
        phases: step.phases,
        ...this.options(candidateId).lifecycle,
        signal: AbortSignal.any([this.signal, stepSignal].filter(Boolean)),
        ...(this.siteLane ? {siteLane: this.siteLane} : {}),
        ...(automationTabKey ? {automationTabKey} : {}),
        ...(automationWorkspaceId ? {automationWorkspaceId: candidateId} : {}),
        ...(automationSourceUrl ? {automationSourceUrl, automationSourceUrls} : {}),
        ...(automationPreferredTabId ? {automationPreferredTabId} : {}),
        ...(automationFreshTab ? {automationFreshTab: true} : {}),
        ...(automationResumeRecord ? {automationResumeRecord: true} : {}),
        ...(pacedUrl ? {pacedUrl} : {}),
        ...(documentObservation ? {documentObservation: true} : {}),
      });
    } catch (error) {
      if (
        (!client.browser && client.connection === 'existing') ||
        error.code === 'BROWSER_DISCONNECTED'
      ) {
        this.connections.disconnected(candidateId);
        return {content: [{type: 'text', text: JSON.stringify(browserWaitResult())}]};
      }
      throw error;
    }
    if (!result.isError)
      for (const part of result.content ?? []) {
        if (part.type !== 'text') continue;
        try {
          const slot = client.tabs.get(JSON.parse(part.text).tabId);
          if (slot) slot.previewAt = Date.now();
        } catch {}
      }
    return result;
  }
  // The connected client for a workspace, or null when nothing is connected or
  // the profile changed. UI reads must never start Chrome or prompt for permission.
  async connectedClient(candidateId) {
    const connection = this.clients.get(candidateId);
    if (!connection) return null;
    const connected = await connection.pending.catch(() => null),
      client = connected?.client;
    if (
      !client ||
      client.closed ||
      this.clients.get(candidateId) !== connection ||
      client.profile?.directory !== this.options(candidateId).profile?.directory
    )
      return null;
    return client;
  }
  async focus(candidateId, context) {
    return (await this.connect(candidateId)).client.focus(context.tabId);
  }
  probeAutomationSource(id, task) {
    const connection = this.clients.get(id),
      client = connection?.client;
    if (
      this.closed ||
      !client ||
      client.closed ||
      client.busy ||
      this.operations.has(id) ||
      !this.status(id).ready
    )
      return Promise.resolve({ready: false, deferred: true});
    return this.enqueue(
      id,
      () => {
        if (
          this.clients.get(id) !== connection ||
          client.profile?.directory !== this.options(id).profile?.directory
        )
          return {ready: false, deferred: true};
        return checkSourceBrowser(client, id, task);
      },
      {checkActive: false},
    );
  }
  async workspaceTabs(id) {
    const client = await this.connectedClient(id);
    if (!client || (client.connection === 'existing' && !client.browser?.isConnected())) return [];
    const ownTab = (slot) => {
      const owner = client.automationWorkspaces.get(slot.id);
      if (owner) return owner === id;
      // Tabs created before workspace labels were added remain in this browser's
      // exact owned-target set. Never infer ownership from URL or profile alone.
      return client.connection === 'existing' ? client.transport?.owned.has(slot.id) : true;
    };
    return [...client.tabs.values()]
      .filter(
        (slot) =>
          slot.id !== client.homeId &&
          !client.spareTabs?.has(slot.id) &&
          !slot.page.isClosed() &&
          ownTab(slot),
      )
      .map((slot) => ({
        tabId: slot.id,
        url: slot.page.url(),
        title: slot.observed?.title ?? '',
        browser: 'Jev Chrome',
        ...(client.automationRuns.has(slot.id) ? {runId: client.automationRuns.get(slot.id)} : {}),
        ...(client.automationTabs.get(slot.id)?.startsWith('record:')
          ? {recordId: client.automationTabs.get(slot.id).slice(7)}
          : {}),
        ...(client.automationSources.has(slot.id)
          ? {sourceUrl: client.automationSources.get(slot.id)}
          : {}),
      }));
  }
  // Every tab of each workspace's Jev browser, home and spares included, with
  // the labels the close rules read. Diagnostics only; nothing is changed.
  async tabAudit(only = null) {
    const workspaces = [];
    for (const [workspaceId, connection] of this.clients) {
      if (only && workspaceId !== only) continue;
      const client = await connection.pending.then(
        (value) => value.client,
        () => null,
      );
      if (!client || (client.connection === 'existing' && !client.browser?.isConnected())) {
        workspaces.push({workspaceId, connected: false, tabs: []});
        continue;
      }
      const tabs = [...client.tabs.values()]
        .filter((slot) => !slot.page.isClosed())
        .map((slot) => ({
          tabId: slot.id,
          url: slot.page.url(),
          role:
            slot.id === client.homeId ? 'home' : client.spareTabs.has(slot.id) ? 'spare' : 'task',
          runId: client.automationRuns.get(slot.id),
          key: client.automationTabs.get(slot.id),
          recordId: client.automationTabs.get(slot.id)?.startsWith('record:')
            ? client.automationTabs.get(slot.id).slice(7)
            : undefined,
          sourceUrl: client.automationSources.get(slot.id),
          labelledWorkspace: client.automationWorkspaces.get(slot.id),
          verification: Boolean(slot.verification),
        }));
      workspaces.push({workspaceId, connected: true, windowId: client.windowId, tabs});
    }
    return workspaces;
  }
  async focusWorkspaceTab(id, tabId) {
    if (
      typeof tabId !== 'string' ||
      !(await this.workspaceTabs(id)).some((tab) => tab.tabId === tabId)
    )
      throw Object.assign(Error('No open tab was found for this workspace.'), {
        code: 'TAB_MISSING',
      });
    const connection = this.clients.get(id),
      client = (await connection?.pending)?.client,
      slot = client?.tabs.get(tabId);
    if (this.clients.get(id) !== connection || !slot || slot.page.isClosed())
      throw Object.assign(Error('The tab was closed.'), {code: 'TAB_MISSING'});
    await client.bringToFront(slot);
    return {focused: true};
  }
  async closeWorkspaceTabs(id, selection) {
    if (
      !Array.isArray(selection) ||
      !selection.length ||
      selection.some(
        (tab) => !tab || typeof tab.tabId !== 'string' || typeof tab.url !== 'string',
      ) ||
      new Set(selection.map((tab) => tab.tabId)).size !== selection.length
    )
      throw Error('The tabs to close are invalid.');
    return this.enqueue(
      id,
      async () => {
        const available = new Map((await this.workspaceTabs(id)).map((tab) => [tab.tabId, tab]));
        if (
          selection.some((tab) => {
            const live = available.get(tab.tabId);
            return !live || live.url !== tab.url || live.sourceUrl !== tab.sourceUrl;
          })
        )
          throw Object.assign(Error('The tabs changed. Refresh the list and try again.'), {
            code: 'TAB_CHANGED',
          });
        const connection = this.clients.get(id),
          client = (await connection?.pending)?.client;
        if (this.clients.get(id) !== connection || !client)
          throw Object.assign(Error('The Chrome connection closed.'), {code: 'TAB_MISSING'});
        const closed = [],
          failed = [];
        for (const tab of selection) {
          const slot = client.tabs.get(tab.tabId);
          if (!slot || slot.page.isClosed() || slot.page.url() !== tab.url) {
            failed.push(tab.tabId);
            continue;
          }
          try {
            slot.closeReason = 'user';
            await slot.page.close({runBeforeUnload: false});
            client.forgetTab(tab.tabId);
            closed.push(tab.tabId);
          } catch {
            failed.push(tab.tabId);
          }
        }
        if (closed.length) await client.onTabsClosed(closed);
        await client.persistTabs();
        return {closed, failed};
      },
      {checkActive: false},
    );
  }
  // A failed source check leaves its tab open for the user; the resumed run
  // closes it like a finished run's tab.
  closeSourceCheck(id, run) {
    return this.finishAutomationRun(
      id,
      {id: sourceCheckOwner(run.taskId), workerId: run.workerId},
      {closeTabs: true, keepForms: false},
    );
  }
  async finishAutomationRun(
    id,
    run,
    {
      closeTabs = false,
      sourceAccessReset = false,
      runIds = [run.id],
      keepForms = true,
      pendingTabIds = [],
      closeAll = false,
      recordIds = [],
    } = {},
  ) {
    if (!closeTabs) return {closed: []};
    const connection = this.clients.get(id);
    if (!connection) return {deferred: true};
    // The app's own close pass, also when an agent's finish call ends the run:
    // it waits its turn instead of returning unrun like a busy agent step.
    return outsideBrowserTurn(() =>
      this.forWorker(run.workerId ?? 'main').enqueue(
        id,
        async () => {
          const client = await this.connectedClient(id);
          if (!client || this.clients.get(id) !== connection) return {deferred: true};
          return client.closeFinishedAutomationRunTabs(runIds, id, {
            keepForms,
            pendingTabIds,
            closeAll,
            recordIds,
            ...(sourceAccessReset ? {resetSource: run.sourceUrl} : {}),
          });
        },
        {checkActive: false},
      ),
    );
  }
  async close({closeTabs = false} = {}) {
    this.closed = true;
    this.connections.close();
    // Cancel all queued connections before an active one releases its turn.
    await Promise.all(
      [...this.clients].map(async ([key, {pending}]) => {
        try {
          const {client} = await pending;
          const result = await client.close({closeTabs});
          if (closeTabs && result?.closed?.length) this.onTabsClosed?.(key, result.closed);
          if (result?.failed?.length)
            console.warn(`Could not close Chrome tabs: ${result.failed.join(', ')}`);
        } catch (error) {
          console.warn('Could not close the browser connection:', error);
        }
      }),
    );
    this.clients.clear();
  }
}
