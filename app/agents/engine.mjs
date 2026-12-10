// @ts-check
import {execFile, spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {launchEnvironment} from './launch-environment.mjs';
import {engineError} from './installation.mjs';
export class Engine {
  constructor(binary, directory, onEvent) {
    this.pending = new Map();
    this.child = spawn(binary, [directory], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: launchEnvironment(),
    });
    const lines = createInterface({input: this.child.stdout});
    lines.on('line', (line) => {
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        return;
      }
      if (value.id) {
        const p = this.pending.get(value.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(value.id);
        value.error ? p.reject(engineError(value.error)) : p.resolve(value.result);
      } else onEvent(value);
    });
    this.child.stderr.on('data', (data) =>
      onEvent({event: 'diagnostic', text: data.toString().slice(-4000)}),
    );
    const fail = (message) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(Error(message));
      }
      this.pending.clear();
      onEvent({event: 'engine_exit', message});
    };
    this.child.on('error', (e) => fail(e.message));
    this.child.on('exit', (code, signal) => fail(`Engine exited: ${code ?? signal}`));
  }
  request(op, args = {}) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('The engine response timed out; check the status before starting again.'));
      }, 60000);
      this.pending.set(id, {resolve, reject, timer});
      this.child.stdin.write(JSON.stringify({id, op, ...args}) + '\n', (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }
  // Normally the engine answers stop and exits once its input closes. A stop it
  // never answers means it hangs, so it is killed at once; either way the exit
  // must be seen before a replacement is allowed to start.
  async close({stopTimeout = 8000, grace = 3000, exitTimeout = 8000, kill = killProcessTree} = {}) {
    const child = this.child,
      running = () => child.exitCode === null && child.signalCode == null;
    if (!running()) return;
    const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
    const exitWithin = (ms) => {
      let timer;
      return Promise.race([
        exited,
        new Promise((resolve) => (timer = setTimeout(resolve, ms, false))),
      ]).finally(() => clearTimeout(timer));
    };
    let timer;
    // A PTY stop may fail after its shell has already exited. What matters is
    // that the engine process is gone.
    const stop = await Promise.race([
      this.request('stop').then(
        () => 'stopped',
        () => 'failed',
      ),
      new Promise((resolve) => (timer = setTimeout(resolve, stopTimeout, 'timeout'))),
    ]).finally(() => clearTimeout(timer));
    if (!running()) return;
    child.stdin.end();
    if (stop === 'timeout' || !(await exitWithin(grace))) kill(child);
    if (!(await exitWithin(exitTimeout)))
      throw Error('Could not verify that the engine shut down; no new session was opened.');
  }
}

// On Windows the engine's agent runtimes are child processes of their own, and
// killing only the engine would leave them running: taskkill /T takes down the
// tree. Bounded, and the engine itself is killed whatever taskkill reports.
export function killProcessTree(child, {platform = process.platform, run = execFile} = {}) {
  const killEngine = () => {
    try {
      child.kill('SIGKILL');
    } catch {}
  };
  if (platform !== 'win32' || !child.pid) return killEngine();
  try {
    run(
      'taskkill',
      ['/pid', String(child.pid), '/T', '/F'],
      {timeout: 5000, windowsHide: true},
      killEngine,
    );
  } catch {
    killEngine();
  }
}
