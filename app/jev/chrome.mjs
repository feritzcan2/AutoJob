import {readFile} from 'node:fs/promises';
import {execFile, spawn} from 'node:child_process';
import path from 'node:path';
import {
  chromeDataError,
  chromeUserDataDirectory,
  readChromeLocalState,
} from '../browser/chrome-profiles.mjs';
import {findChrome} from '../browser/chrome-installation.mjs';
import {installedExtensionDirectory} from './extension-folder.mjs';
import {EXTENSION_ID} from './extension.mjs';
// A cold Chrome process stays alive. Never wait for process exit; cancelling a
// connection must not terminate the user's newly opened Chrome.
const exec = (file, args, {signal, windowsHide}) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(file, args, {windowsHide, detached: true, stdio: 'ignore'});
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });

export function extensionMissingMessage(directory = installedExtensionDirectory()) {
  return (
    'The AutoJob Chrome extension is not installed and enabled in the selected profile. In Chrome, ' +
    'open chrome://extensions, turn on Developer mode and drag this folder onto the page (or choose ' +
    '“Load unpacked”): ' +
    directory
  );
}
// Steps the setup screens show next to the missing-extension message.
export const EXTENSION_INSTALL_STEPS = [
  {
    icon: 'toggle',
    text: 'Open chrome://extensions in Chrome and turn on Developer mode (top right).',
  },
  {icon: 'folder', text: 'Drag the AutoJob extension folder onto that page.'},
  {icon: 'check', text: 'Done. AutoJob notices the extension and connects on its own.'},
];
export function extensionMissingError(directory) {
  return Object.assign(Error(extensionMissingMessage(directory)), {code: 'EXTENSION_MISSING'});
}

// Chrome records installed extensions in the profile's preference files; an
// unpacked extension has a settings record but no Extensions/<id> directory.
export async function extensionInstalledInProfile(
  profile,
  {directory = chromeUserDataDirectory(), extensionId = EXTENSION_ID} = {},
) {
  if (!/^[\w -]{1,100}$/.test(profile)) return false;
  for (const file of ['Preferences', 'Secure Preferences']) {
    let prefs;
    try {
      prefs = JSON.parse(await readFile(path.join(directory, profile, file), 'utf8'));
    } catch (error) {
      // A blocked Chrome data folder needs the user's permission, not the extension.
      const blocked = chromeDataError(error);
      if (blocked !== error) throw blocked;
      continue;
    }
    const record = prefs?.extensions?.settings?.[extensionId];
    if (record && typeof record === 'object' && Object.keys(record).length)
      return record.state !== 0;
  }
  return false;
}

export async function resolveChromeProfile(selected) {
  if (selected?.directory) {
    if (!/^[\w -]{1,100}$/.test(selected.directory)) throw Error('Invalid Chrome profile.');
    return selected.directory;
  }
  const state = await readChromeLocalState();
  return state.profile?.last_used ?? 'Default';
}

// Opens a URL in the selected regular Chrome profile, starting Chrome when it
// is closed. The AutoJob extension closes its own connect page afterwards.
export async function openChromeUrl(
  url,
  selected,
  {
    directory = chromeUserDataDirectory(),
    findChromeImpl = findChrome,
    execImpl = exec,
    signal,
  } = {},
) {
  signal?.throwIfAborted();
  const state = await readChromeLocalState(directory);
  const profile = selected?.directory ?? state.profile?.last_used ?? 'Default';
  if (!/^[\w -]{1,100}$/.test(profile) || !state.profile?.info_cache?.[profile])
    throw Error('The selected existing Chrome profile was not found.');
  const args = [`--profile-directory=${profile}`, url];
  const executable = await findChromeImpl();
  if (!executable)
    throw Error('Google Chrome was not found. Install Chrome and open it at least once.');
  signal?.throwIfAborted();
  await execImpl(executable, args, {windowsHide: true, signal});
}

// Windows lets a background process take the foreground only when the process
// in front allows it. A process this (front) app starts may allow any process,
// so Chrome's own focus request that follows is honoured instead of only
// flashing the taskbar. The grant ends with the user's next input.
const ALLOW_FOREGROUND =
  "Add-Type -Namespace AutoJob -Name Foreground -MemberDefinition '" +
  '[DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int processId);' +
  "'; [void][AutoJob.Foreground]::AllowSetForegroundWindow(-1)";
const allowForeground = () =>
  new Promise((resolve) =>
    execFile(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(ALLOW_FOREGROUND, 'utf16le').toString('base64'),
      ],
      {windowsHide: true, timeout: 5000},
      (error) => resolve(!error),
    ),
  );

// Runs activate (the extension focusing the tab's window inside Chrome) and
// makes the system show that window above the app in front.
// macOS lets an app in the background raise its window only when the app in
// front hands over activation: asking Launch Services from this (front) app
// afterwards makes Chrome the active app, showing that window.
export async function activateChrome(
  activate,
  {
    platform = process.platform,
    findChromeImpl = findChrome,
    execImpl = exec,
    allowForegroundImpl = allowForeground,
  } = {},
) {
  if (platform === 'win32') await allowForegroundImpl().catch(() => false);
  await activate();
  if (platform !== 'darwin') return;
  const executable = await findChromeImpl().catch(() => null),
    bundle = executable?.match(/^(.*?\.app)\/Contents\/MacOS\//)?.[1];
  if (bundle) await execImpl('/usr/bin/open', ['-a', bundle], {windowsHide: true}).catch(() => {});
}
