// @ts-check
import {readdir} from 'node:fs/promises';
import path from 'node:path';

// The Codex desktop app from the Microsoft Store registers only helper
// aliases, not a codex command. Look for its package in the background so the
// missing-command message can say why the CLI is still not found.
let codexStoreApp = false;
export async function detectCodexStoreApp(
  env = process.env,
  {platform = process.platform, readdirImpl = readdir} = {},
) {
  if (platform !== 'win32') return false;
  const local = Object.entries(env).find(([key]) => key.toUpperCase() === 'LOCALAPPDATA')?.[1];
  if (typeof local !== 'string' || !path.win32.isAbsolute(local)) return false;
  try {
    return (await readdirImpl(path.win32.join(local, 'Packages'))).some((name) =>
      /^OpenAI\.Codex_/i.test(String(name)),
    );
  } catch {
    return false;
  }
}
export function refreshCodexStoreApp() {
  return detectCodexStoreApp().then((found) => (codexStoreApp = found));
}
if (process.platform === 'win32') refreshCodexStoreApp();

export function missingAgentMessage(
  provider,
  {platform = process.platform, storeApp = codexStoreApp} = {},
) {
  const label =
    provider === 'opencode' ? 'OpenCode' : provider === 'codex' ? 'Codex CLI' : 'Claude Code';
  const login =
    provider === 'opencode'
      ? 'opencode auth login'
      : provider === 'codex'
        ? 'codex login'
        : 'claude auth login';
  const store = provider === 'codex' && platform === 'win32';
  if (store) refreshCodexStoreApp();
  const note =
    store && storeApp
      ? ' The Codex desktop app from the Microsoft Store is installed, but it does not include the Codex CLI that AutoJob uses; install the CLI separately, for example with npm install -g @openai/codex.'
      : '';
  return `AutoJob could not find the ${label} command.${note} Check with ${provider} --version in a terminal. If the command works, quit AutoJob completely and open it from the same terminal. AutoJob does not include this tool; if it is not installed, install it separately and sign in with ${login}. Then continue the setup. Your saved information is kept.`;
}

// Only the Codex CLI runs a separate app server that the engine waits for.
export function agentStartMessage(exited) {
  return `The Codex CLI was found, but its app server ${exited ? 'stopped right after it started' : 'did not start within 45 seconds'}. Check that codex app-server --help works in a terminal; if it does not, update the Codex CLI and sign in again with codex login. Then start the workspace again. Your saved information is kept.`;
}

// The engine may follow its message with ": <detail>"; keep it as a short
// trailing sentence.
function details(detail) {
  const text = (detail ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.]+$/, '');
  if (!text) return '';
  return ` Details: ${text.length > 300 ? text.slice(0, 299).trimEnd() + '…' : text}.`;
}

export function engineErrorMessage(message) {
  const missing =
    /^agent CLI for (codex|claude|opencode) was not found on the launch PATH(?:: ([^]*))?$/.exec(
      message,
    );
  if (missing) return missingAgentMessage(missing[1]) + details(missing[2]);
  const start =
    /^the provider runtime (exited during startup|did not start in time)(?:: ([^]*))?$/.exec(
      message,
    );
  return start ? agentStartMessage(start[1].startsWith('exited')) + details(start[2]) : message;
}

// An engine error as an Error; a missing agent command, or one whose runtime
// does not start, carries code agent_missing, so the caller stops the
// workspace instead of failing each task.
export function engineError(message) {
  const text = engineErrorMessage(message);
  return Object.assign(Error(text), text === message ? {} : {code: 'agent_missing'});
}
