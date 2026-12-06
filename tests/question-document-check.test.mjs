import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkQuestionFields,
  quoteInDocuments,
  documentIndex,
} from '../app/automation/document-check.mjs';
import {normalizeFields} from '../app/automation/question-forms.mjs';

// A CV text layer as a PDF reader returns it: uneven spacing, dates apart from titles.
const CV = `## documents/cv.pdf
Alex Example
Phone: +00 555 01 23
Staff software engineer
EMPLOYMENT HISTORY
Staff   software   engineer ,   Example Group
Led backend API design and cloud deployment for a platform with millions of users.
08/2019 – Present
Backend   developer ,   Sample Corp
Built REST services in .NET and PostgreSQL.
06/2015 – 08/2019
EDUCATION
Bachelor's ,   Example   university   Country
FREELANCE PROJECTS
Appointment tracker: scalable scrapers in python and selenium with an admin dashboard.
Nationality: Examplish`;

const field = (id, label, extra = {}) => ({id, label, type: 'text', required: true, ...extra});

test('a field whose words the CV contains goes back to the agent with the passage', () => {
  const {ask, fromDocuments} = checkQuestionFields(
    [
      field(
        'recent_role',
        'Which option best describes your most recent role as a software engineer?',
        {
          type: 'select',
          options: ['Engineer', 'Senior engineer', 'Architect/Lead'],
          basis: 'not_in_documents',
        },
      ),
      field(
        'web',
        'Professional (not university) web services software engineering experience: which level applies?',
      ),
      field('math', 'How did you perform in mathematics at high school?', {
        basis: 'not_in_documents',
        searched: ['high school', 'grade'],
      }),
      field('race', 'Race or ethnicity', {basis: 'not_a_document_fact', reason: 'Voluntary.'}),
    ],
    CV,
  );
  assert.deepEqual(
    fromDocuments.map((f) => f.fieldId),
    ['recent_role', 'web'],
  );
  assert.match(fromDocuments[0].passages[0], /Staff software engineer/);
  assert.deepEqual(fromDocuments[0].options, ['Engineer', 'Senior engineer', 'Architect/Lead']);
  assert.deepEqual(
    ask.map((f) => f.id),
    ['math', 'race'],
  );
  // The basis and reason reach the stored question; the check-only keys do not.
  const stored = normalizeFields(ask);
  assert.deepEqual(stored[1], {
    id: 'race',
    label: 'Race or ethnicity',
    type: 'text',
    required: true,
    basis: 'not_a_document_fact',
    reason: 'Voluntary.',
  });
  assert.equal(stored[0].searched, undefined);
});

test('the words the agent searched for find a skill named only in a project line', () => {
  const {ask, fromDocuments} = checkQuestionFields(
    [field('python', 'Professional Python experience', {searched: ['Python']})],
    CV,
  );
  assert.equal(ask.length, 0);
  assert.match(fromDocuments[0].passages[0], /scrapers in python and selenium/);
});

test('a one-word label is matched as a word', () => {
  const {fromDocuments} = checkQuestionFields([field('nat', 'Nationality')], CV);
  assert.match(fromDocuments[0].passages[0], /Nationality: Examplish/);
});

test('unclear_in_documents passes with a quote the documents contain, whatever its spacing', () => {
  const grade = field('grade', 'Bachelor degree result with grading system', {
    basis: 'unclear_in_documents',
    quote: "Bachelor's , Example university Country",
    reason: 'The CV names the degree but no grade.',
  });
  const {ask, fromDocuments} = checkQuestionFields([grade], CV);
  assert.equal(fromDocuments.length, 0);
  assert.deepEqual(
    ask.map((f) => f.id),
    ['grade'],
  );
  assert.throws(
    () => checkQuestionFields([{...grade, quote: 'Master of Science, Example university'}], CV),
    /grade: basis unclear_in_documents needs quote/,
  );
  assert.equal(quoteInDocuments(documentIndex(CV), 'staff software engineer, example group'), true);
  // A number quoted without the document's spacing is still the document's text.
  assert.equal(quoteInDocuments(documentIndex(CV), '5550123'), true);
  assert.equal(quoteInDocuments(documentIndex(CV), '5550124'), false);
  assert.equal(quoteInDocuments(documentIndex(CV), '555'), false);
});

test('a choice on the form is not asked as free text, and radio options come from the form', () => {
  const form = [
    {label: 'Python experience', type: 'combobox', required: true},
    {
      question: 'Are you willing to travel for company events?',
      type: 'radio',
      options: [{option: 'Yes, any time'}, {option: 'Occasionally'}, {option: 'No'}],
    },
  ];
  assert.throws(
    () =>
      checkQuestionFields(
        [field('py', 'Python experience level', {formField: 'Python experience'})],
        '',
        form,
      ),
    /is a choice \(combobox\)/,
  );
  const {ask} = checkQuestionFields(
    [
      field('travel', 'Are you willing to travel for company events?', {
        type: 'select',
        options: ['Yes', 'No'],
        basis: 'not_a_document_fact',
      }),
    ],
    CV,
    form,
  );
  assert.deepEqual(ask[0].options, ['Yes, any time', 'Occasionally', 'No']);
});

test('without readable documents every field is asked', () => {
  const fields = [field('role', 'Most recent role as a software engineer')];
  assert.deepEqual(checkQuestionFields(fields, '').ask, fields);
});

test('a decision is not matched by the wording of a cover letter', () => {
  const letter = `${CV}\n\n## documents/letter.pdf\nDear Hiring Team, I'd like to apply for the open position on your team. Even though there is a lot I want to talk about, I will mention only the systems I built.`;
  const decision = field(
    'apply_anyway',
    'Apply to this record even though the listing requires very good German and your saved level is B1?',
    {type: 'boolean', basis: 'not_a_document_fact', reason: 'A decision about this listing.'},
  );
  const {ask, fromDocuments} = checkQuestionFields([decision], letter);
  assert.equal(fromDocuments.length, 0);
  assert.deepEqual(
    ask.map((f) => f.id),
    ['apply_anyway'],
  );
  // Labelled as a missing fact, the filler words still never match.
  assert.equal(
    checkQuestionFields([{...decision, basis: 'not_in_documents'}], letter).fromDocuments.length,
    0,
  );
});
