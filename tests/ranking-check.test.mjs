import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceDatabase} from '../app/workspaces/database.mjs';
import {AutomationStore} from '../app/automation/store.mjs';
import {WebTasks} from '../app/automation/web-template.mjs';
import {automationWorkflow} from '../app/automation/worker.mjs';
import {parseRanking, rankingProblem} from '../app/scoring/ranking-check.mjs';

// Rubrics where the core of the target is bundled with general criteria, so a
// record without the core still reaches the minimum score, in several fields.
const loose = [
  [
    'Tech stack match (Rust, cloud, PostgreSQL): 35\nRole and seniority fit: 25\nScope fit: 15\nWork setup fit: 15\nEnglish-friendly environment: 10',
    '65',
  ],
  [
    'Intensive care nursing experience: 30\nShift pattern fit: 25\nCommute within 30 minutes: 25\nTeam size: 20',
    '60',
  ],
  ['- Primary school teaching licence: 40\n- Class size: 30\n- Distance to school: 30', '60'],
  ['Balcony and quiet street — 30\nPrice under budget — 40\nDistrict — 30', '60'],
];

test('a rubric where a record missing the heaviest criterion qualifies is refused in any field', () => {
  for (const [ranking, score_threshold] of loose) {
    const problem = rankingProblem({ranking, score_threshold});
    assert.match(problem, /entirely misses the heaviest criterion/, ranking);
    assert.match(problem, /Cap: if <the core requirement> is not met/);
  }
});

test('a rubric with a high enough threshold or a cap below it is accepted', () => {
  const ranking =
    'Intensive care nursing experience (accepted as one of several wards: at most half): 40\nShift pattern fit: 25\nCommute within 30 minutes: 20\nTeam size: 15';
  assert.equal(rankingProblem({ranking, score_threshold: '61'}), null);
  assert.match(rankingProblem({ranking, score_threshold: '60'}), /can still score 60/);
  const capped =
    loose[0][0] + '\nCap: if Rust is not named in the role, the total score is at most 60.';
  assert.equal(rankingProblem({ranking: capped, score_threshold: '65'}), null);
  assert.match(rankingProblem({ranking: capped, score_threshold: '60'}), /can still score 60/);
  // An empty threshold is the default minimum score for automatic action (70).
  assert.equal(rankingProblem({ranking: loose[2][0], score_threshold: ''}), null);
});

test('weights must add up to 100; single-line and unweighted rubrics are left to the agent', () => {
  assert.match(
    rankingProblem({ranking: 'Skills: 50\nRole: 30', score_threshold: '80'}),
    /add up to 80/,
  );
  for (const ranking of [
    'Skills 60, role 40.',
    'Yetkinlik %70, deneyim %30.',
    'Price matters most.',
    '',
  ])
    assert.equal(rankingProblem({ranking, score_threshold: '10'}), null, ranking);
  assert.deepEqual(
    parseRanking('1. Skills: 60 points\n2) Role = 40%\nCap: otherwise at most 50.'),
    {
      weights: [
        {label: 'Skills', weight: 60},
        {label: 'Role', weight: 40},
      ],
      cap: 50,
    },
  );
});

test('save_automation_plan refuses a loose rubric, keeps the profile, and checks merged chat criteria', async (t) => {
  const core = new WorkspaceDatabase(':memory:'),
    db = new AutomationStore(core),
    a = db.create('job-search', {
      goal: 'Find nursing jobs',
      criteria: {preferences: 'Hamburg', ranking: 'Fit', score_threshold: '60'},
      sources: ['https://example.test/jobs'],
    });
  db.review(a.id);
  const runtime = new WebTasks(db, {launch: async () => ({close: async () => {}})});
  t.after(async () => {
    await runtime.close();
    core.close();
  });
  const chat = await runtime.message(a.id, 'Improve my scoring'),
    flow = automationWorkflow({db, run: chat, signal: {aborted: false}, browser: {}}),
    save = (criteria) =>
      flow.call(a.id, chat.id, 'save_automation_plan', {
        title: a.title,
        criteria: Object.entries(criteria).map(([key, value]) => ({key, value})),
      });
  // The saved threshold (60) applies when the chat sends only the rubric.
  await assert.rejects(save({ranking: loose[1][0]}), /can still score 70.*Nothing was saved/s);
  assert.equal(db.get(a.id).criteria.ranking, 'Fit');
  assert.equal(db.get(a.id).planDraft, undefined);
  const fixed =
    loose[1][0] + '\nCap: if intensive care experience is missing, the total score is at most 55.';
  const draft = await save({ranking: fixed});
  assert.equal(draft.applied, false);
  assert.equal(db.get(a.id).planDraft.plan.criteria.ranking, fixed);
  // Lowering the threshold to the cap is checked against the pending rubric.
  await assert.rejects(save({score_threshold: '55'}), /can still score 55/);
  // Saving other fields never trips over an older rubric.
  await save({preferences: 'Hamburg or Bremen'});
});
