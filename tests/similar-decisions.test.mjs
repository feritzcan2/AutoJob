import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceDatabase} from '../app/workspaces/database.mjs';
import {AutomationStore} from '../app/automation/store.mjs';
import {normalizeFields, SIMILAR_KEY} from '../app/automation/question-forms.mjs';
import {earlierRecordAnswers} from '../app/automation/task-context.mjs';
import {addHardRule} from '../app/automation/profile-updates.mjs';

const RULE = 'Accept if not stated: The role does not require German at C1 level or higher';
const decision = {
  id: 'apply_anyway',
  label: 'Apply even though the listing requires German at C1?',
  type: 'boolean',
  basis: 'not_a_document_fact',
  reason: 'A decision about this listing.',
  similarRule: RULE,
};

function fixture(t) {
  const core = new WorkspaceDatabase(':memory:'),
    db = new AutomationStore(core),
    definition = db.template('job-search');
  t.after(() => core.close());
  const a = db.create('job-search', {
    goal: 'Find suitable jobs',
    criteria: Object.fromEntries(
      definition.fields.filter((f) => f.required).map((f) => [f.id, 'Known']),
    ),
    sources: ['https://jobs.test/search'],
  });
  db.review(a.id);
  const seed = db.begin(a.id, 'run'),
    records = [1, 2].map((n) =>
      db.record(a.id, seed.id, {
        url: `https://jobs.test/listing/${n}`,
        title: `Synthetic listing ${n}`,
        summary: 'Observed facts',
      }),
    );
  db.finish(a.id, seed.id, 'completed', 'Observed');
  return {db, id: a.id, records};
}

test('similarRule is kept only as an elimination rule on a yes/no decision', () => {
  assert.equal(normalizeFields([decision])[0].similarRule, RULE);
  // Left out instead of failing the question, which would cost the task an error.
  assert.equal(
    normalizeFields([{...decision, similarRule: 'Skip German C1 listings'}])[0].similarRule,
    undefined,
  );
  assert.equal(
    normalizeFields([{...decision, type: 'text', basis: 'not_in_documents'}])[0].similarRule,
    undefined,
  );
});

test('a decision applied to similar listings is stored and reaches other records as standing', (t) => {
  const {db, id, records} = fixture(t);
  const fact = {id: 'notice', label: 'Notice period', type: 'text', basis: 'not_in_documents'};
  const q = db.askQuestion(id, {
    text: 'Synthetic listing 1 requires German at C1.',
    recordId: records[0].id,
    fields: [decision, fact],
  });
  // Only a yes/no decision can stand for similar listings; the key is not a field.
  const answered = db.answerQuestion(id, q.id, {
    apply_anyway: false,
    notice: 'Three months',
    [SIMILAR_KEY]: ['apply_anyway', 'notice'],
  });
  assert.deepEqual(answered.standing, ['apply_anyway']);
  assert.deepEqual(answered.answerValues, {apply_anyway: false, notice: 'Three months'});
  const earlier = earlierRecordAnswers(db.get(id).questions, records[1].id);
  const standing = earlier.find((e) => e.question === decision.label);
  assert.equal(standing.standing, true);
  assert.match(standing.context, /requires German at C1/);
  assert.equal(earlier.find((e) => e.question === 'Notice period').standing, undefined);
});

test('an answer without the option keeps the decision to its own record', (t) => {
  const {db, id, records} = fixture(t);
  const q = db.askQuestion(id, {text: 'C1 listing', recordId: records[0].id, fields: [decision]});
  assert.equal(db.answerQuestion(id, q.id, {apply_anyway: false}).standing, undefined);
  assert.equal(earlierRecordAnswers(db.get(id).questions, records[1].id)[0].standing, undefined);
});

test('the elimination rule from a similar-listings No is added once without a restart', (t) => {
  const {db, id} = fixture(t);
  const revision = db.get(id).revision;
  assert.equal(addHardRule(db, id, RULE), true);
  assert.equal(addHardRule(db, id, RULE.toLowerCase()), false);
  const a = db.get(id);
  assert.equal(a.criteria.hard_rules, RULE);
  assert.equal(a.revision, revision);
  assert.equal(a.profileUpdate, undefined);
});

test('an answer that settles conflicting earlier answers replaces only the older ones', (t) => {
  const {db, id, records} = fixture(t);
  const listing = (n) => {
    const run = db.begin(id, 'run'),
      item = db.record(id, run.id, {
        url: `https://jobs.test/listing/${n}`,
        title: `Synthetic listing ${n}`,
        summary: 'Observed facts',
      });
    db.finish(id, run.id, 'completed', 'Observed');
    return item;
  };
  const third = listing(3);
  const answer = (recordId, fields, values) =>
    db.answerQuestion(id, db.askQuestion(id, {text: 'Form facts', recordId, fields}).id, values);
  const older = {id: 'math', label: 'High school mathematics standing', type: 'text'},
    newer = {id: 'math', label: 'How did you perform in mathematics?', type: 'text'};
  answer(records[0].id, [older], {math: 'Top 1%'});
  answer(records[1].id, [newer], {math: 'Top 5%'});
  assert.equal(
    earlierRecordAnswers(db.get(id).questions, third.id).filter((e) =>
      /mathematics/.test(e.question),
    ).length,
    2,
  );
  answer(
    third.id,
    [
      {
        id: 'math_settled',
        label: 'Your high school mathematics standing',
        type: 'text',
        basis: 'not_a_document_fact',
        replaces: [older.label, ` ${newer.label.toUpperCase()} `],
      },
    ],
    {math_settled: 'Top 2%'},
  );
  const later = listing(4);
  assert.deepEqual(
    earlierRecordAnswers(db.get(id).questions, later.id)
      .filter((e) => /mathematics/.test(e.question))
      .map((e) => e.answer),
    ['Top 2%'],
  );
  assert.throws(
    () => normalizeFields([{...older, replaces: []}]),
    /replaces must list 1–8 questions/,
  );
});
