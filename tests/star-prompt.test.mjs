import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {STAR_URL, starPrompt, starPromptUsage} from '../app/system/star-prompt.mjs';

const DAY = 86400000,
  MINUTE = 60000;
function database({scans = 3, applications = 1, records = 0, firstAt = 1 * DAY} = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE automation_runs(id TEXT PRIMARY KEY,automation_id TEXT NOT NULL,data TEXT NOT NULL);
    CREATE TABLE workspace_records(id TEXT PRIMARY KEY,data TEXT NOT NULL);`);
  let n = 0;
  const run = (data) =>
    db
      .prepare('INSERT INTO automation_runs VALUES(?,?,?)')
      .run(`r${++n}`, 'w', JSON.stringify(data));
  for (let i = 0; i < scans; i++) run({kind: 'run', status: 'completed', finishedAt: firstAt + i});
  for (let i = 0; i < applications; i++)
    run({kind: 'run', recordOperation: 'execute', status: 'completed', finishedAt: firstAt + 10});
  run({kind: 'run', status: 'blocked', finishedAt: firstAt});
  run({kind: 'run', recordOperation: 'execute', status: 'blocked', finishedAt: firstAt});
  run({kind: 'run', status: 'running', finishedAt: null});
  for (let i = 0; i < records; i++)
    db.prepare('INSERT INTO workspace_records VALUES(?,?)').run(`x${i}`, '{}');
  return db;
}
async function file(t) {
  const directory = await mkdtemp(join(tmpdir(), 'jobloop-star-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return join(directory, 'star-prompt.json');
}
function clock(at) {
  const now = () => clock.at;
  clock.at = at;
  return now;
}

test('usage counts only completed scans and applications', () => {
  assert.deepEqual(starPromptUsage(database({records: 4})), {
    firstUsedAt: 1 * DAY,
    scans: 3,
    applications: 1,
    records: 4,
  });
  assert.deepEqual(starPromptUsage(database({scans: 0, applications: 0})).scans, 0);
});

test('the card waits for days of use, enough scans, an application or records, and uptime', async (t) => {
  const path = await file(t),
    now = clock(5 * DAY);
  const shows = (db) => starPrompt(path, {db, now}).status().show;
  const later = (prompt) => {
    clock.at += 6 * MINUTE;
    return prompt.status().show;
  };
  assert.equal(later(starPrompt(path, {db: database(), now})), true);
  assert.equal(shows(database()), false, 'not in the first minutes after a start');
  assert.equal(later(starPrompt(path, {db: database({scans: 2}), now})), false);
  assert.equal(later(starPrompt(path, {db: database({applications: 0, records: 19}), now})), false);
  assert.equal(later(starPrompt(path, {db: database({applications: 0, records: 20}), now})), true);
  assert.equal(later(starPrompt(path, {db: database({firstAt: clock.at - 2 * DAY}), now})), false);
  assert.equal(later(starPrompt(path, {db: database({scans: 0, applications: 0}), now})), false);
});

test('maybe later snoozes once, then the prompt ends; star and never end it', async (t) => {
  const path = await file(t),
    now = clock(5 * DAY),
    db = database(),
    prompt = starPrompt(path, {db, now});
  clock.at += 6 * MINUTE;
  assert.deepEqual(prompt.status(), {show: true, url: STAR_URL});
  await prompt.answer('later');
  assert.equal(prompt.status().show, false);
  clock.at += 13 * DAY;
  assert.equal(prompt.status().show, false);
  clock.at += 2 * DAY;
  assert.equal(prompt.status().show, true);
  await prompt.answer('later');
  clock.at += 30 * DAY;
  assert.equal(prompt.status().show, false);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).done, 'never');

  for (const choice of ['star', 'never']) {
    const other = await file(t),
      fresh = starPrompt(other, {db, now});
    clock.at += 6 * MINUTE;
    assert.equal(fresh.status().show, true);
    await fresh.answer(choice);
    clock.at += 60 * DAY;
    assert.equal(fresh.status().show, false);
    // The answer survives a restart.
    const restarted = starPrompt(other, {db, now});
    clock.at += 6 * MINUTE;
    assert.equal(restarted.status().show, false);
  }
  await assert.rejects(prompt.answer('maybe'), /Unknown answer/);
});
