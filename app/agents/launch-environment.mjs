// @ts-check
import {homedir, userInfo} from 'node:os';
import {execFile} from 'node:child_process';
import {statSync} from 'node:fs';
import {promisify} from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);
const pathMarker = '\0JOBLOOP_SHELL_PATH=';
const registryKeys = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
];
const registryCache = {
  at: -Infinity,
  values: /** @type {string[]} */ ([]),
  pending: /** @type {Promise<string[]> | null} */ (null),
};

const envValue = (env, name) =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

function directoryExists(directory) {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

// Desktop launchers do not load terminal startup files. In particular, nvm
// usually adds its selected Node (and global CLIs) from an interactive rc file.
// Read only PATH, once at startup, so every child and readiness check agrees.
export async function resolveLaunchEnvironment(
  env = process.env,
  {
    platform = process.platform,
    home = env.HOME ?? homedir(),
    shell = env.SHELL,
    execImpl = exec,
    readRegistry = readRegistryPath,
    exists = directoryExists,
    onLatePath = env === process.env ? addLatePath : undefined,
  } = {},
) {
  const fallback = launchEnvironment(env, platform, home, {readRegistry, exists});
  if (platform === 'win32') return fallback;
  if (!shell) {
    try {
      shell = userInfo().shell;
    } catch {}
  }
  if (typeof shell !== 'string' || !path.posix.isAbsolute(shell)) return fallback;
  const shellPath = async (timeout) => {
    const {stdout} = await execImpl(
      shell,
      [platform === 'darwin' ? '-ilc' : '-ic', `printf '\\0JOBLOOP_SHELL_PATH=%s\\0' "$PATH"`],
      {
        env,
        cwd: home,
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      },
    );
    const start = stdout.lastIndexOf(pathMarker),
      end = start < 0 ? -1 : stdout.indexOf('\0', start + pathMarker.length);
    if (end < 0) return [];
    return stdout
      .slice(start + pathMarker.length, end)
      .split(':')
      .filter((directory) => path.posix.isAbsolute(directory));
  };
  try {
    const directories = await shellPath(5000);
    if (!directories.length) return fallback;
    // Shell ordering also selects the matching Node interpreter for npm shims.
    return {
      ...fallback,
      PATH: [...new Set([...directories, ...fallback.PATH.split(':')])].join(':'),
    };
  } catch (error) {
    // Slow startup files (nvm, large zsh frameworks) can outlast the startup
    // bound. Wait once more in the background rather than delaying the app,
    // and hand a late PATH to the caller for later children and checks.
    if (onLatePath && error?.killed)
      shellPath(30000).then(
        (directories) => directories.length && onLatePath(directories),
        () => {},
      );
    return fallback;
  }
}

function addLatePath(directories) {
  process.env.PATH = [
    ...new Set([...directories, ...(process.env.PATH ?? '').split(':').filter(Boolean)]),
  ].join(':');
}

// Installers update the machine and user PATH in the registry; a running app
// keeps the PATH it started with, and a GUI launch may never have seen it.
// Read both again in the background (bounded, failures ignored) and give
// launches the last result, so a CLI installed after AutoJob started is found
// without restarting it and without blocking the main process.
export function refreshRegistryPath(
  env = process.env,
  {execImpl = exec, now = Date.now, cache = registryCache} = {},
) {
  if (cache.pending) return cache.pending;
  const reg = path.win32.join(envValue(env, 'SYSTEMROOT') ?? 'C:\\Windows', 'System32', 'reg.exe');
  const read = (key) =>
    Promise.resolve()
      .then(() =>
        execImpl(reg, ['query', key, '/v', 'Path'], {
          encoding: 'utf8',
          timeout: 1500,
          killSignal: 'SIGKILL',
          windowsHide: true,
        }),
      )
      .then(
        ({stdout}) => /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(String(stdout))?.[1],
        () => undefined,
      );
  const pending = Promise.all(registryKeys.map(read)).then((values) => {
    Object.assign(cache, {at: now(), values: values.filter(Boolean), pending: null});
    return cache.values;
  });
  cache.pending = pending;
  return pending;
}

// The last registry PATH read; a stale one starts a new background read.
export function readRegistryPath(
  env = process.env,
  {now = Date.now(), cache = registryCache} = {},
) {
  if (!(now >= cache.at && now - cache.at < 5000)) void refreshRegistryPath(env, {cache});
  return cache.values;
}

// Finder supplies a minimal PATH. Keep inherited command precedence while
// making conventional user CLI and Homebrew installations discoverable by
// both readiness probes and the engine's provider processes.
export function launchEnvironment(
  env = process.env,
  platform = process.platform,
  home = env.HOME ?? homedir(),
  {readRegistry = readRegistryPath, exists = directoryExists} = {},
) {
  if (platform === 'win32') return windowsEnvironment(env, home, readRegistry, exists);
  const inherited = env.PATH ? env.PATH.split(':') : [];
  const user = (directory) => path.posix.join(home, directory);
  const homeKnown = typeof home === 'string' && path.posix.isAbsolute(home);
  const additions = homeKnown ? [user('.local/bin'), user('.bun/bin'), user('.opencode/bin')] : [];
  // Less common installers: the legacy Claude Code local install (a shell
  // alias, never on PATH), a user npm prefix, Volta and pnpm. Only when present.
  if (homeKnown)
    additions.push(
      ...[
        user('.claude/local'),
        user('.npm-global/bin'),
        user('.volta/bin'),
        user(platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'),
      ].filter((directory) => exists(directory)),
    );
  if (platform === 'darwin') additions.push('/opt/homebrew/bin', '/usr/local/bin');
  return {
    ...env,
    PATH: [...inherited, ...additions.filter((directory) => !inherited.includes(directory))].join(
      ':',
    ),
  };
}

// Windows: append the registry PATH and the usual per-user CLI folders that
// exist, after the inherited entries, comparing folders case-insensitively.
function windowsEnvironment(env, home, readRegistry, exists) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'Path',
    current = env[key] ?? '';
  const expand = (entry) =>
    entry
      .trim()
      .replace(/%([^%;]+)%/g, (whole, name) => envValue(env, name.toUpperCase()) ?? whole);
  const id = (entry) =>
    path.win32
      .normalize(entry)
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  const seen = new Set(
    current
      .split(';')
      .filter(Boolean)
      .map((entry) => id(expand(entry))),
  );
  const profile = [envValue(env, 'USERPROFILE'), home].find(
      (value) => typeof value === 'string' && path.win32.isAbsolute(value),
    ),
    appData = envValue(env, 'APPDATA'),
    localAppData = envValue(env, 'LOCALAPPDATA');
  const fallbacks = [
    [appData, 'npm'],
    [profile, '.local', 'bin'],
    [localAppData, 'pnpm'],
    [localAppData, 'Volta', 'bin'],
    [profile, '.volta', 'bin'],
    [profile, '.bun', 'bin'],
  ]
    .filter(([base]) => typeof base === 'string' && path.win32.isAbsolute(base))
    .map((parts) => path.win32.join(...parts))
    .filter((directory) => exists(directory));
  let registry = [];
  try {
    registry = readRegistry(env).flatMap((value) => value.split(';').map(expand));
  } catch {}
  const additions = [];
  for (const entry of [...registry, ...fallbacks]) {
    // An unexpanded %NAME% or relative entry cannot name a folder.
    if (!entry || entry.includes('%') || !path.win32.isAbsolute(entry)) continue;
    if (seen.has(id(entry))) continue;
    seen.add(id(entry));
    additions.push(entry);
  }
  if (!additions.length) return {...env};
  return {...env, [key]: [current.replace(/;+$/, ''), ...additions].filter(Boolean).join(';')};
}
