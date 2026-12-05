// @ts-check
import {readFileSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';

// A one-off sidebar card that asks people who have used AutoJob for a while to
// star the repository. It is shown at most twice and never again after the
// person stars or declines.
export const STAR_URL = 'https://github.com/feritzcan2/AutoJob';
const DAY = 86400000;
export const STAR_RULES = {
  usedDays: 3,
  scans: 3,
  applications: 1,
  records: 20,
  snoozeDays: 14,
  // Keep the card out of the first minutes after a start.
  uptime: 5 * 60000,
};

/** How much this install has been used: first finished run, completed scans and applications, records. */
export function starPromptUsage(db) {
  const row = db
    .prepare(
      `SELECT min(json_extract(data,'$.finishedAt')) AS first,
       sum(json_extract(data,'$.kind')='run' AND json_extract(data,'$.recordOperation') IS NULL
         AND json_extract(data,'$.status')='completed') AS scans,
       sum(json_extract(data,'$.recordOperation')='execute' AND json_extract(data,'$.status')='completed') AS applications
       FROM automation_runs WHERE json_extract(data,'$.finishedAt') IS NOT NULL`,
    )
    .get();
  return {
    firstUsedAt: row?.first ?? null,
    scans: row?.scans ?? 0,
    applications: row?.applications ?? 0,
    records: db.prepare('SELECT count(*) AS n FROM workspace_records').get()?.n ?? 0,
  };
}

export function starPrompt(file, {db, now = Date.now, rules = STAR_RULES}) {
  const started = now();
  let state = {},
    writing = Promise.resolve();
  try {
    state = JSON.parse(readFileSync(file, 'utf8')) ?? {};
  } catch {}
  const save = (patch) => {
    state = {...state, ...patch};
    const text = JSON.stringify(state);
    writing = writing.catch(() => {}).then(() => writeFile(file, text));
    return writing;
  };
  function eligible() {
    const at = now();
    if (state.done || at < (state.snoozedUntil ?? 0) || at - started < rules.uptime) return false;
    const usage = starPromptUsage(db);
    return (
      usage.firstUsedAt != null &&
      at - usage.firstUsedAt >= rules.usedDays * DAY &&
      usage.scans >= rules.scans &&
      (usage.applications >= rules.applications || usage.records >= rules.records)
    );
  }
  return {
    status: () => ({show: eligible(), url: STAR_URL}),
    /** 'star' and 'never' end the prompt; the first 'later' snoozes it, the second ends it. */
    async answer(choice) {
      if (!['star', 'later', 'never'].includes(choice)) throw Error('Unknown answer');
      if (choice === 'later' && !state.snoozedUntil)
        await save({snoozedUntil: now() + rules.snoozeDays * DAY});
      else await save({done: choice === 'later' ? 'never' : choice});
      return {show: false, url: STAR_URL};
    },
  };
}
