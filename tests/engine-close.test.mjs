import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Engine, killProcessTree} from '../app/agents/engine.mjs';
test('PTY stop error is recovered only after the engine exits', async () => {
  const engine = Object.create(Engine.prototype),
    child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  let finish;
  child.stdin = {
    end: () => {
      finish = () => {
        child.exitCode = 0;
        child.emit('exit', 0);
      };
    },
  };
  child.kill = () => assert.fail('No forced kill needed');
  engine.child = child;
  engine.request = async () => {
    throw Error('PTY operation failed: Operation not permitted');
  };
  let done = false;
  const close = engine.close().then(() => (done = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  finish();
  await close;
  assert.equal(done, true);
});
test('already exited engine needs no stop request', async () => {
  const engine = Object.create(Engine.prototype);
  engine.child = {exitCode: 0, signalCode: null};
  engine.request = () => assert.fail('Process already exited');
  await engine.close();
});
function fakeEngine({request} = {}) {
  const engine = Object.create(Engine.prototype),
    child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 4242;
  child.stdin = {end: () => {}};
  child.exit = () => {
    child.exitCode = 1;
    child.emit('exit', 1);
  };
  engine.child = child;
  engine.request = request ?? (() => new Promise(() => {}));
  return {engine, child};
}
test('an unanswered stop kills the engine at once and waits for its exit', async () => {
  const {engine, child} = fakeEngine(),
    kills = [];
  const started = Date.now();
  await engine.close({
    stopTimeout: 20,
    grace: 60000,
    exitTimeout: 60000,
    kill: (target) => {
      kills.push(target);
      setTimeout(() => child.exit(), 30);
    },
  });
  assert.deepEqual(kills, [child]);
  assert.ok(Date.now() - started < 5000);
});
test('an engine that never exits after the kill fails the close within its bound', async () => {
  const {engine} = fakeEngine();
  let killed = 0;
  await assert.rejects(
    engine.close({stopTimeout: 10, grace: 10, exitTimeout: 30, kill: () => killed++}),
    /Could not verify that the engine shut down/,
  );
  assert.equal(killed, 1);
});
test('an answered stop gets a grace period before the kill', async () => {
  const {engine, child} = fakeEngine({request: async () => ({})});
  child.stdin.end = () => setTimeout(() => child.exit(), 10);
  await engine.close({stopTimeout: 1000, grace: 1000, exitTimeout: 10, kill: () => assert.fail()});
});
test('on Windows the kill takes down the whole process tree, then the engine', () => {
  const calls = [],
    child = {pid: 4242, kill: (signal) => calls.push(['kill', signal])};
  killProcessTree(child, {
    platform: 'win32',
    run: (file, args, options, done) => {
      calls.push([file, args, options.timeout]);
      done(Error('not found'));
    },
  });
  assert.deepEqual(calls, [
    ['taskkill', ['/pid', '4242', '/T', '/F'], 5000],
    ['kill', 'SIGKILL'],
  ]);
  calls.length = 0;
  killProcessTree(child, {
    platform: 'win32',
    run: () => {
      throw Error('spawn failed');
    },
  });
  assert.deepEqual(calls, [['kill', 'SIGKILL']]);
  calls.length = 0;
  killProcessTree(child, {platform: 'linux', run: () => assert.fail()});
  assert.deepEqual(calls, [['kill', 'SIGKILL']]);
});
