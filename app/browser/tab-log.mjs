// @ts-check
import {appendFile, mkdir, rename, stat} from 'node:fs/promises';
import path from 'node:path';

// A JSON-lines diagnostic log of two files of at most 4 MB each.
const MAX_BYTES = 4 * 1024 * 1024;
function jsonLog() {
  /** @type {string | null} */
  let file = null,
    size = 0,
    writes = Promise.resolve();
  return {
    /** @param {string} target */
    configure(target) {
      file = target;
      writes = writes
        .then(async () => {
          await mkdir(path.dirname(target), {recursive: true, mode: 0o700});
          size = await stat(target).then(
            (s) => s.size,
            () => 0,
          );
        })
        .catch(() => {});
    },
    file: () => file,
    /** @param {string} event @param {object} fields */
    write(event, fields) {
      if (!file) return;
      const target = file,
        line = JSON.stringify({at: new Date().toISOString(), event, ...fields}) + '\n';
      writes = writes
        .then(async () => {
          if (size + line.length > MAX_BYTES) {
            await rename(target, target.replace(/\.jsonl$/, '.1.jsonl')).catch(() => {});
            size = 0;
          }
          await appendFile(target, line, {mode: 0o600});
          size += Buffer.byteLength(line);
        })
        .catch(() => {});
    },
  };
}

// Tab lifecycle log: one JSON line per Jev tab opened, labelled, kept or
// closed, and per finished run's close decision, so a tab left open can be
// traced to the run and the decision that kept it. It holds no page content:
// URLs keep only their origin and path.
const tabs = jsonLog();
/** @param {string} target */
export const configureTabLog = (target) => tabs.configure(target);
export const tabLogFile = () => tabs.file();

// Browser step log: one JSON line per workspace browser step with its wait in
// the workspace queue and its own duration (and the parts of a Jev page
// action), so a slow step shows whether it waited or worked. Tool names and
// times only, no page content.
const steps = jsonLog();
/** @param {string} target */
export const configureStepLog = (target) => steps.configure(target);
/** @param {string} event @param {object} [fields] */
export const logStep = (event, fields = {}) => steps.write(event, fields);

export function shortUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol.startsWith('http') ? url.origin + url.pathname : url.protocol;
  } catch {
    return '';
  }
}

/** @param {string} event @param {object} [fields] */
export const logTab = (event, fields = {}) => tabs.write(event, fields);
