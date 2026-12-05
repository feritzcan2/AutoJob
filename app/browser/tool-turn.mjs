// @ts-check
import {AsyncLocalStorage} from 'node:async_hooks';

// One agent tool call's turn at its workspace's browser queue. The agent's
// client gives up on a tool call after a fixed time (Claude Code moves it to
// the background after 120 s), so a call whose first browser step waits behind
// other workers past `queueUntil` returns unrun instead of acting later behind
// the agent's back. Once a step ran, the turn's next steps (the page read
// after an action) go ahead of other workers' steps.
/** @typedef {{queueUntil?: number, executed?: boolean}} BrowserTurn */
const turns = new AsyncLocalStorage();
/** @returns {BrowserTurn | undefined} */
export const currentBrowserTurn = () => turns.getStore();
/** @template T @param {BrowserTurn | undefined} turn @param {() => T} run @returns {T} */
export const withBrowserTurn = (turn, run) => (turn ? turns.run(turn, run) : run());
// Work that outlives the tool call (a Jev task running between polls) takes no
// part in the turn that started it.
/** @template T @param {() => T} run @returns {T} */
export const outsideBrowserTurn = (run) => turns.exit(run);

export class BrowserBusyError extends Error {
  /** @param {number} ms @param {'queue' | 'site'} [reason] */
  constructor(ms, reason = 'queue') {
    super(
      reason === 'site'
        ? `Not run: this site's next page open is in ${Math.round(ms / 1000)} s (the app spaces page opens per site), so this call did nothing. Repeat the same call; it keeps its slot.`
        : `Not run: the other agents of this workspace held the browser for ${Math.round(ms / 1000)} s, so this call did nothing on the page. Repeat the same call; it keeps its place in line.`,
    );
    this.code = 'BROWSER_BUSY';
  }
}
