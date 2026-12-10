import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Engine} from '../app/agents/engine.mjs';
import {collectReadiness} from '../app/system/readiness.mjs';
import {
  detectCodexStoreApp,
  engineErrorMessage,
  missingAgentMessage,
  refreshCodexStoreApp,
} from '../app/agents/installation.mjs';

test(
  'missing CLI errors give the same recovery steps through readiness and engine requests',
  {timeout: 10000},
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'jobloop-missing-cli-')),
      file = path.join(directory, 'engine.mjs');
    let engine;
    await writeFile(
      file,
      `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{
 const {id,op,provider}=JSON.parse(line);
 const error=op==='launch'?'agent CLI for '+provider+' was not found on the launch PATH':op==='start'?'the provider runtime '+provider:op==='unknown'?'Unrelated engine failure':null;
 console.log(JSON.stringify({id,error,result:{}}));
}).on('close',()=>process.exit(0));
`,
    );
    try {
      // Both messages read the same Microsoft Store app state.
      await refreshCodexStoreApp();
      engine = new Engine(process.execPath, file, () => {});
      for (const provider of ['codex', 'claude', 'opencode']) {
        const readiness = await collectReadiness({provider}, {findExecutable: async () => null});
        const detail = readiness.checks.find((check) => check.id === 'agent').detail;
        assert.equal(readiness.ready, false);
        assert.ok(detail.includes(provider + ' --version'));
        assert.ok(
          detail.includes(
            provider === 'opencode'
              ? 'opencode auth login'
              : provider === 'codex'
                ? 'codex login'
                : 'claude auth login',
          ),
        );
        assert.match(detail, /AutoJob does not include this tool/);
        await assert.rejects(
          engine.request('launch', {provider}),
          (error) => error.message === detail && error.code === 'agent_missing',
        );
      }
      for (const [reason, wording] of [
        ['exited during startup', /stopped right after it started/],
        ['did not start in time', /did not start within 45 seconds/],
      ])
        await assert.rejects(engine.request('start', {provider: reason}), (error) => {
          assert.match(error.message, wording);
          assert.match(error.message, /codex app-server --help/);
          assert.equal(error.code, 'agent_missing');
          return true;
        });
      await assert.rejects(engine.request('unknown'), (error) => {
        assert.equal(error.message, 'Unrelated engine failure');
        assert.equal(error.code, undefined);
        return true;
      });
      assert.deepEqual(await engine.request('catalog'), {});
    } finally {
      await engine?.close();
      await rm(directory, {recursive: true, force: true});
    }
  },
);

test('engine errors with a trailing detail keep their recovery steps and add a short detail', () => {
  const missing = engineErrorMessage(
    'agent CLI for claude was not found on the launch PATH: only an app execution alias exists',
  );
  assert.ok(missing.startsWith(missingAgentMessage('claude')));
  assert.ok(missing.endsWith(' Details: only an app execution alias exists.'));
  const start = engineErrorMessage(
    'the provider runtime did not start in time: ' + 'x'.repeat(1000) + '\n\nmore',
  );
  assert.match(start, /did not start within 45 seconds/);
  const detail = start.slice(start.indexOf(' Details: '));
  assert.ok(detail.length < 320);
  assert.ok(detail.endsWith('….'));
  assert.equal(
    engineErrorMessage('the provider runtime exited during startup: '),
    engineErrorMessage('the provider runtime exited during startup'),
  );
  for (const unrelated of [
    'agent CLI for codex was not found on the launch PATHS',
    'the provider runtime did not start in time soon',
    'before: the provider runtime exited during startup',
  ])
    assert.equal(engineErrorMessage(unrelated), unrelated);
});

test('a missing Codex CLI on Windows explains that the Microsoft Store app does not include it', async () => {
  const store = missingAgentMessage('codex', {platform: 'win32', storeApp: true});
  assert.match(
    store,
    /^AutoJob could not find the Codex CLI command\. The Codex desktop app from the Microsoft Store is installed, but it does not include the Codex CLI/,
  );
  assert.match(store, /npm install -g @openai\/codex/);
  assert.match(store, /codex --version/);
  assert.match(store, /codex login/);
  for (const message of [
    missingAgentMessage('codex', {platform: 'win32', storeApp: false}),
    missingAgentMessage('codex', {platform: 'darwin', storeApp: true}),
    missingAgentMessage('claude', {platform: 'win32', storeApp: true}),
  ])
    assert.doesNotMatch(message, /Microsoft Store/);
  const env = {LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local'},
    listed = [];
  const readdirImpl = (names) => async (directory) => {
    listed.push(directory);
    return names;
  };
  assert.equal(
    await detectCodexStoreApp(env, {
      platform: 'win32',
      readdirImpl: readdirImpl(['Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'OpenAI.Codex_fixture']),
    }),
    true,
  );
  assert.deepEqual(listed, ['C:\\Users\\fixture\\AppData\\Local\\Packages']);
  assert.equal(
    await detectCodexStoreApp(env, {
      platform: 'win32',
      readdirImpl: readdirImpl(['OpenAI.CodexRuntime_fixture', 'Other.Codex_fixture']),
    }),
    false,
  );
  assert.equal(
    await detectCodexStoreApp(env, {
      platform: 'win32',
      readdirImpl: async () => {
        throw Object.assign(Error('denied'), {code: 'EACCES'});
      },
    }),
    false,
  );
  for (const [input, platform] of [
    [env, 'darwin'],
    [{}, 'win32'],
    [{LOCALAPPDATA: 'relative'}, 'win32'],
  ])
    assert.equal(
      await detectCodexStoreApp(input, {
        platform,
        readdirImpl: () => assert.fail('must not list packages'),
      }),
      false,
    );
});
