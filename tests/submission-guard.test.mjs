import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSubmitLabel,
  clickTargetLabel,
  classifySubmission,
  assertSubmitAllowed,
  submissionGuidance,
} from '../app/records/submission.mjs';
import {uncertainSubmissionBlocker} from '../app/automation/finish.mjs';

test('submit labels are recognized across languages and navigation buttons are not', () => {
  for (const label of [
    'Submit application',
    'Submit',
    'Send application',
    'Bewerbung absenden',
    'Jetzt senden',
    'Başvuruyu gönder',
    'Envoyer ma candidature',
  ])
    assert.equal(isSubmitLabel(label), true, label);
  for (const label of ['Apply now', 'Jetzt bewerben', 'Next', 'Weiter', 'Back', 'Cancel', '', null])
    assert.equal(isSubmitLabel(label), false, String(label));
  // A submit word next to a navigation word is not a final submit.
  assert.equal(isSubmitLabel('Back to submit page'), false);
});

test('the clicked target label is read from the worker snapshot', () => {
  const page = {
    url: 'https://jobs.example.com/apply',
    clickTargets: [
      {targetId: 't-1', label: 'Weiter', role: 'button'},
      {targetId: 't-2', label: 'Bewerbung absenden', role: 'button'},
    ],
  };
  const snapshot = {text: 'Page URL: https://jobs.example.com/apply\n' + JSON.stringify(page)};
  assert.equal(clickTargetLabel(snapshot, 't-2'), 'Bewerbung absenden');
  assert.equal(clickTargetLabel(snapshot, 't-1'), 'Weiter');
  assert.equal(clickTargetLabel(snapshot, 't-9'), null);
  assert.equal(clickTargetLabel(null, 't-1'), null);
  // Truncated JSON still yields the label through the textual fallback.
  const truncated = {text: snapshot.text.slice(0, snapshot.text.length - 5)};
  assert.equal(clickTargetLabel(truncated, 't-2'), 'Bewerbung absenden');
});

test('the fresh page after a submit is classified from generic wording', () => {
  assert.equal(
    classifySubmission('Success – Thank you for submitting your application!').outcome,
    'confirmed',
  );
  assert.equal(classifySubmission('Vielen Dank für Ihre Bewerbung.').outcome, 'confirmed');
  assert.equal(
    classifySubmission('Application status: Application submitted').outcome,
    'confirmed',
  );
  const error = classifySubmission(
    'Error submitting application. Perhaps this email has already been entered.',
  );
  assert.equal(error.outcome, 'error');
  assert.match(error.quote, /Error submitting/);
  assert.equal(
    classifySubmission("We couldn't submit your application. Please try again.").outcome,
    'error',
  );
  assert.equal(classifySubmission('Phone number is required').outcome, 'validation');
  assert.equal(classifySubmission('Preview is being created').outcome, 'unknown');
  assert.equal(classifySubmission('').quote, null);
  for (const outcome of ['confirmed', 'error', 'validation', 'unknown'])
    assert.equal(typeof submissionGuidance({outcome}), 'string');
});

test('a page that holds the application for an emailed link or code is a needs_code step', () => {
  for (const text of [
    'Verify your email\nWe sent an email to a@b.c. Click the verification link to complete your application.',
    'Thank you for applying!\nPlease verify your email address to complete your application.',
    'A verification code was sent to a@b.c. Enter the code below.\nSecurity code',
    'Bitte bestätigen Sie Ihre E-Mail-Adresse über den Bestätigungslink.',
  ]) {
    const page = classifySubmission(text);
    assert.equal(page.outcome, 'verify', text);
    assert.match(submissionGuidance(page), /needs_code/);
    const blocker = uncertainSubmissionBlocker({category: 'technical', reason: 'x'}, page);
    assert.equal(blocker.category, 'needs_code');
    assert.ok(blocker.reason.length <= 160);
    assert.match(blocker.reason, /confirm the application/);
  }
  // A confirmation that only mentions a receipt email is still a confirmation.
  assert.equal(
    classifySubmission(
      'Thank you for applying! We have sent you a confirmation email with the details.',
    ).outcome,
    'confirmed',
  );
  // A security-code field already on the form is not the reaction to the click.
  const form = 'Apply\nEnter the verification code\nEmail';
  assert.equal(classifySubmission(form + '\nPreview', form).outcome, 'unknown');
  const long = uncertainSubmissionBlocker(null, {
    outcome: 'verify',
    quote: 'Verify your email '.repeat(20),
  });
  assert.ok(long.reason.length <= 160);
  assert.equal(
    uncertainSubmissionBlocker(null, {outcome: 'verify', quote: null}).category,
    'needs_code',
  );
});

test('only a reserved execute run may click submit, and only once', () => {
  assert.throws(
    () => assertSubmitAllowed({recordOperation: 'prepare', actionId: 'r1'}, 'Submit'),
    /Only an application/,
  );
  assert.throws(
    () => assertSubmitAllowed({recordOperation: 'execute'}, 'Submit'),
    /reserve_automation_action/,
  );
  assert.doesNotThrow(() =>
    assertSubmitAllowed({recordOperation: 'execute', actionId: 'r1'}, 'Submit'),
  );
  assert.throws(
    () =>
      assertSubmitAllowed(
        {recordOperation: 'execute', actionId: 'r1', submission: {outcome: 'unknown'}},
        'Submit',
      ),
    /Submission was already attempted/,
  );
  assert.throws(
    () =>
      assertSubmitAllowed(
        {recordOperation: 'execute', actionId: 'r1', submission: {outcome: 'error'}},
        'Submit',
      ),
    /Do not click again/,
  );
  // A form validation message means the first click did not submit: one retry is fine.
  assert.doesNotThrow(() =>
    assertSubmitAllowed(
      {recordOperation: 'execute', actionId: 'r1', submission: {outcome: 'validation'}},
      'Submit',
    ),
  );
});

test('wording that was already on the form before the click is not the site reaction', () => {
  const page = (text, fields) =>
    'Page URL: https://jobs.example/apply\n' +
    JSON.stringify({url: 'https://jobs.example/apply', text, fillFields: fields, uploads: []});
  const survey = 'Name\nHow do you identify? Please select all that apply.\nI prefer not to answer';
  const before = page(survey + '\nSubmit Application', [{fieldId: 'f1'}]);
  // Same survey text after the click, form gone, no error: unknown + formGone.
  const gone = classifySubmission(page('Overview\nApplication\n' + survey, []), before);
  assert.equal(gone.outcome, 'unknown');
  assert.equal(gone.formGone, true);
  assert.match(submissionGuidance(gone), /form disappeared/);
  // A new validation line after the click still counts.
  const invalid = classifySubmission(
    page(survey + '\nEmail is required', [{fieldId: 'f1'}]),
    before,
  );
  assert.equal(invalid.outcome, 'validation');
  assert.equal(invalid.quote, 'Email is required');
  assert.equal(invalid.formGone, false);
  // A confirmation line that appears after the click is confirmed.
  const done = classifySubmission(page('Thank you for applying!\n' + survey, []), before);
  assert.equal(done.outcome, 'confirmed');
  // Without a before text every line counts, as in the plain-text tests above.
  assert.equal(classifySubmission(page(survey, []), '').outcome, 'validation');
});
