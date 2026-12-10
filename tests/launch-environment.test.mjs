import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm, mkdir, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
  launchEnvironment,
  readRegistryPath,
  refreshRegistryPath,
  resolveLaunchEnvironment,
} from '../app/agents/launch-environment.mjs';
import {collectReadiness, findExecutable, readinessEnvironment} from '../app/system/readiness.mjs';
import {Engine} from '../app/agents/engine.mjs';

const chrome = {
  findChrome: async () => '/chrome',
  listChromeProfiles: async () => [{directory: 'Default', name: 'Personal'}],
  resolveChromeProfile: async (selected) => selected?.directory ?? 'Default',
  extensionInstalled: async () => true,
  jevStatus: async () => ({configured: true}),
};
test('macOS GUI PATH discovers Homebrew agent CLIs with the same environment used for login checks', async () => {
  const inherited = {HOME: '/Users/fixture', PATH: '/usr/bin:/bin:/usr/sbin:/sbin'},
    checked = [];
  const result = await collectReadiness(
    {provider: 'codex'},
    {
      ...chrome,
      env: inherited,
      platform: 'darwin',
      home: inherited.HOME,
      findExecutable: (name, options) =>
        findExecutable(name, {
          ...options,
          accessImpl: async (file) => {
            checked.push(file);
            if (file !== '/opt/homebrew/bin/codex') throw Error('missing');
          },
          statImpl: async () => ({isFile: () => true}),
        }),
      inspectLogin: async (provider, file, {env}) => {
        assert.equal(provider, 'codex');
        assert.equal(file, '/opt/homebrew/bin/codex');
        assert.deepEqual(env, launchEnvironment(inherited, 'darwin'));
        return {id: 'login', state: 'ready', label: 'Session', detail: 'Fixture'};
      },
    },
  );
  assert.equal(result.ready, true);
  assert.equal(result.checks.find((check) => check.id === 'agent').state, 'ready');
  assert.ok(checked.includes('/opt/homebrew/bin/codex'));
  assert.equal(
    checked.some((file) => file.endsWith('/bun')),
    false,
  );
  assert.equal(inherited.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
});
test('launch repair preserves command precedence, appends missing paths only, and leaves Windows unchanged', () => {
  const input = {
    HOME: '/Users/fixture',
    PATH: '/custom/bin:/usr/local/bin:/usr/bin',
    OTHER: 'preserved',
  };
  const output = launchEnvironment(input, 'darwin');
  assert.equal(
    output.PATH,
    '/custom/bin:/usr/local/bin:/usr/bin:/Users/fixture/.local/bin:/Users/fixture/.bun/bin:/Users/fixture/.opencode/bin:/opt/homebrew/bin',
  );
  assert.deepEqual(launchEnvironment(output, 'darwin'), output);
  assert.equal(output.OTHER, 'preserved');
  assert.notEqual(output, input);
  assert.equal(readinessEnvironment, launchEnvironment);
  const windows = {USERPROFILE: 'C:\\Users\\fixture', Path: 'C:\\tools;C:\\Windows'};
  assert.deepEqual(
    launchEnvironment(windows, 'win32', undefined, {readRegistry: () => [], exists: () => false}),
    windows,
  );
  const linux = launchEnvironment({PATH: '/usr/bin'}, 'linux', '/home/fixture');
  assert.equal(
    linux.PATH,
    '/usr/bin:/home/fixture/.local/bin:/home/fixture/.bun/bin:/home/fixture/.opencode/bin',
  );
});
test('engine spawn inherits the repaired launch environment', {timeout: 10000}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'jobloop-engine-env-')),
    file = path.join(directory, 'fixture.mjs');
  let engine;
  await writeFile(
    file,
    `import {createInterface} from 'node:readline';\nconsole.log(JSON.stringify({event:'environment',path:process.env.PATH}));\ncreateInterface({input:process.stdin}).on('line',line=>{const value=JSON.parse(line);console.log(JSON.stringify({id:value.id,result:{}}));}).on('close',()=>process.exit(0));\n`,
  );
  const previous = process.env.PATH;
  try {
    process.env.PATH =
      process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin:/bin:/usr/sbin:/sbin';
    const expected = Object.entries(launchEnvironment()).find(
      ([key]) => key.toUpperCase() === 'PATH',
    )?.[1];
    let receive;
    const observed = new Promise((resolve) => {
      receive = resolve;
    });
    engine = new Engine(process.execPath, file, (event) => {
      if (event.event === 'environment') receive(event.path);
    });
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    assert.equal(await observed, expected);
    await engine.close();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    await engine?.close();
    await rm(directory, {recursive: true, force: true});
  }
});

test('Linux desktop launch discovers terminal-installed CLIs and their Node interpreter', async () => {
  const env = {HOME: '/home/fixture', SHELL: '/bin/bash', PATH: '/usr/bin:/bin', KEEP: 'desktop'},
    bin = '/home/fixture/.nvm/versions/node/v22.14.0/bin';
  const resolved = await resolveLaunchEnvironment(env, {
    platform: 'linux',
    execImpl: async (file, args, options) => {
      assert.equal(file, '/bin/bash');
      assert.equal(args[0], '-ic');
      assert.match(args[1], /JOBLOOP_SHELL_PATH/);
      assert.equal(options.timeout, 5000);
      assert.equal(options.killSignal, 'SIGKILL');
      assert.equal(options.cwd, env.HOME);
      assert.equal(options.env, env);
      return {
        stdout: `Welcome to bash\n\0JOBLOOP_SHELL_PATH=${bin}:/usr/bin:/bin:.:relative\0Goodbye\n`,
        stderr: 'no job control',
      };
    },
  });
  assert.equal(
    resolved.PATH,
    `${bin}:/usr/bin:/bin:/home/fixture/.local/bin:/home/fixture/.bun/bin:/home/fixture/.opencode/bin`,
  );
  assert.equal(resolved.KEEP, 'desktop');
  assert.equal(env.PATH, '/usr/bin:/bin');
  const readiness = await collectReadiness(
    {provider: 'codex'},
    {
      ...chrome,
      env: resolved,
      platform: 'linux',
      home: env.HOME,
      findExecutable: (name, options) =>
        findExecutable(name, {
          ...options,
          accessImpl: async (file) => {
            if (file !== `${bin}/codex`) throw Error('missing');
          },
          statImpl: async () => ({isFile: () => true}),
        }),
      inspectLogin: async (provider, file, {env}) => {
        assert.equal(file, `${bin}/codex`);
        assert.equal(env.PATH, resolved.PATH);
        return {id: 'login', state: 'ready'};
      },
    },
  );
  assert.equal(readiness.ready, true);
});

test(
  'real Bash rc PATH reaches engine children and launches an npm-style CLI',
  {skip: process.platform === 'win32', timeout: 10000},
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'jobloop-shell-')),
      bin = path.join(home, '.nvm/versions/node/fixture/bin'),
      file = path.join(home, 'engine.mjs');
    const previous = process.env.PATH;
    let engine;
    try {
      await mkdir(bin, {recursive: true});
      await symlink(process.execPath, path.join(bin, 'node'));
      await writeFile(
        path.join(bin, 'codex'),
        '#!/usr/bin/env node\nconsole.log("fixture-codex");\n',
        {mode: 0o755},
      );
      await writeFile(
        path.join(home, '.bashrc'),
        'export PATH="$HOME/.nvm/versions/node/fixture/bin:$PATH"\nprintf "shell startup noise\\n"\n',
      );
      const env = await resolveLaunchEnvironment(
        {HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/bash'},
        {platform: 'linux'},
      );
      assert.equal(await findExecutable('codex', {env}), path.join(bin, 'codex'));
      await writeFile(
        file,
        `import {createInterface} from 'node:readline';
import {execFileSync} from 'node:child_process';
createInterface({input:process.stdin}).on('line',line=>{const {id,op}=JSON.parse(line);console.log(JSON.stringify({id,result:op==='probe'?execFileSync('codex',['--version'],{encoding:'utf8'}).trim():{}}));}).on('close',()=>process.exit(0));
`,
      );
      process.env.PATH = env.PATH;
      engine = new Engine(process.execPath, file, () => {});
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      assert.equal(await engine.request('probe'), 'fixture-codex');
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      await engine?.close();
      await rm(home, {recursive: true, force: true});
    }
  },
);

test('shell recovery tolerates missing, noisy or stalled shells and skips Windows', async () => {
  const env = {HOME: '/home/fixture', SHELL: '/bin/bash', PATH: '/usr/bin'};
  for (const execImpl of [
    async () => {
      throw Object.assign(Error('timeout'), {code: 'ETIMEDOUT'});
    },
    async () => ({stdout: 'startup failed'}),
    async () => ({stdout: '\0JOBLOOP_SHELL_PATH=.:relative\0'}),
    async () => ({stdout: '\0JOBLOOP_SHELL_PATH=/unclosed'}),
  ]) {
    assert.deepEqual(
      await resolveLaunchEnvironment(env, {platform: 'linux', execImpl}),
      launchEnvironment(env, 'linux'),
    );
  }
  const windows = {Path: 'C:\\Windows', SHELL: '/bin/bash'};
  assert.deepEqual(
    await resolveLaunchEnvironment(windows, {
      platform: 'win32',
      execImpl: () => assert.fail('must not invoke a shell'),
      readRegistry: () => [],
      exists: () => false,
    }),
    windows,
  );
  assert.deepEqual(
    await resolveLaunchEnvironment(
      {...env, SHELL: 'relative'},
      {platform: 'linux', execImpl: () => assert.fail('must use an absolute shell')},
    ),
    launchEnvironment({...env, SHELL: 'relative'}, 'linux'),
  );
});

test('Windows launch adds the current registry PATH and existing user CLI folders', () => {
  const env = {
    USERPROFILE: 'C:\\Users\\fixture',
    APPDATA: 'C:\\Users\\fixture\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local',
    SystemRoot: 'C:\\Windows',
    Path: 'C:\\tools;C:\\WINDOWS\\system32\\;',
  };
  const present = new Set([
    'C:\\Users\\fixture\\AppData\\Roaming\\npm',
    'C:\\Users\\fixture\\.local\\bin',
    'C:\\Users\\fixture\\AppData\\Local\\pnpm',
  ]);
  const output = launchEnvironment(env, 'win32', 'C:\\Users\\fixture', {
    readRegistry: () => [
      '%SystemRoot%\\System32;C:\\Program Files\\nodejs\\',
      '%USERPROFILE%\\AppData\\Roaming\\npm;%UNSET_FIXTURE%\\bin;relative;;C:\\tools\\',
    ],
    exists: (directory) => present.has(directory),
  });
  // Inherited entries keep their order; registry entries come next, then
  // fallbacks that exist, each folder once regardless of case or slashes.
  assert.equal(
    output.Path,
    'C:\\tools;C:\\WINDOWS\\system32\\;C:\\Program Files\\nodejs\\;C:\\Users\\fixture\\AppData\\Roaming\\npm;C:\\Users\\fixture\\.local\\bin;C:\\Users\\fixture\\AppData\\Local\\pnpm',
  );
  assert.equal(Object.keys(output).filter((key) => key.toUpperCase() === 'PATH').length, 1);
  assert.equal(env.Path, 'C:\\tools;C:\\WINDOWS\\system32\\;');
  // A failing registry read keeps the inherited PATH and still adds fallbacks.
  const failed = launchEnvironment({...env, Path: ''}, 'win32', undefined, {
    readRegistry: () => {
      throw Error('registry unavailable');
    },
    exists: (directory) => directory === 'C:\\Users\\fixture\\.local\\bin',
  });
  assert.equal(failed.Path, 'C:\\Users\\fixture\\.local\\bin');
});

test('registry PATH is read in the background, bounded, parses both value types and ignores failures', async () => {
  const calls = [];
  const execImpl = async (file, args, options) => {
    calls.push({file, args, options});
    if (args[1] === 'HKCU\\Environment') throw Object.assign(Error('timeout'), {code: 'ETIMEDOUT'});
    return {
      stdout:
        'HKEY_LOCAL_MACHINE\\SYSTEM\\Fixture\\Environment\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Fixture Tools\r\n\r\n',
    };
  };
  const env = {SystemRoot: 'D:\\Win'},
    now = Date.now(),
    cache = {at: -Infinity, values: [], pending: null};
  const first = refreshRegistryPath(env, {execImpl, now: () => now, cache});
  // A read already under way is shared, not started again.
  assert.equal(refreshRegistryPath(env, {execImpl, cache}), first);
  assert.deepEqual(await first, ['%SystemRoot%\\system32;C:\\Fixture Tools']);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].file, 'D:\\Win\\System32\\reg.exe');
  assert.deepEqual(calls[0].args.slice(2), ['/v', 'Path']);
  assert.ok(calls.every(({options}) => options.timeout <= 2000 && options.windowsHide));
  // Launches read the cached result without waiting.
  assert.deepEqual(readRegistryPath(env, {now: now + 1000, cache}), [
    '%SystemRoot%\\system32;C:\\Fixture Tools',
  ]);
  assert.deepEqual(
    await refreshRegistryPath(env, {
      execImpl: async () => ({stdout: '    Path    REG_SZ    C:\\Later\r\n'}),
      cache,
    }),
    ['C:\\Later', 'C:\\Later'],
  );
});

test('macOS and Linux add less common CLI folders only when they exist', () => {
  const present = new Set([
    '/Users/fixture/.claude/local',
    '/Users/fixture/.volta/bin',
    '/Users/fixture/Library/pnpm',
    '/home/fixture/.npm-global/bin',
    '/home/fixture/.local/share/pnpm',
  ]);
  const exists = (directory) => present.has(directory);
  assert.equal(
    launchEnvironment({PATH: '/usr/bin'}, 'darwin', '/Users/fixture', {exists}).PATH,
    '/usr/bin:/Users/fixture/.local/bin:/Users/fixture/.bun/bin:/Users/fixture/.opencode/bin:/Users/fixture/.claude/local:/Users/fixture/.volta/bin:/Users/fixture/Library/pnpm:/opt/homebrew/bin:/usr/local/bin',
  );
  assert.equal(
    launchEnvironment({PATH: '/usr/bin'}, 'linux', '/home/fixture', {exists}).PATH,
    '/usr/bin:/home/fixture/.local/bin:/home/fixture/.bun/bin:/home/fixture/.opencode/bin:/home/fixture/.npm-global/bin:/home/fixture/.local/share/pnpm',
  );
});

test('a shell that outlasts the startup bound is read again in the background', async () => {
  const env = {HOME: '/Users/fixture', SHELL: '/bin/zsh', PATH: '/usr/bin'},
    timeouts = [];
  let late;
  const received = new Promise((resolve) => {
    late = resolve;
  });
  const resolved = await resolveLaunchEnvironment(env, {
    platform: 'darwin',
    exists: () => false,
    execImpl: async (file, args, options) => {
      timeouts.push(options.timeout);
      if (timeouts.length === 1) throw Object.assign(Error('killed'), {killed: true});
      return {stdout: '\0JOBLOOP_SHELL_PATH=/Users/fixture/.nvm/bin:/usr/bin\0'};
    },
    onLatePath: late,
  });
  assert.deepEqual(resolved, launchEnvironment(env, 'darwin', env.HOME, {exists: () => false}));
  assert.deepEqual(await received, ['/Users/fixture/.nvm/bin', '/usr/bin']);
  assert.equal(timeouts[0], 5000);
  assert.ok(timeouts[1] > 5000);
  // Other failures do not retry.
  let calls = 0;
  await resolveLaunchEnvironment(env, {
    platform: 'darwin',
    exists: () => false,
    execImpl: async () => {
      calls++;
      throw Object.assign(Error('exit'), {code: 1});
    },
    onLatePath: () => assert.fail('must not report a late PATH'),
  });
  assert.equal(calls, 1);
});
