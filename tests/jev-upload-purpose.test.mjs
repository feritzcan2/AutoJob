import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {validateUploadPurpose, validateUploadRole} from '../app/jev/upload.mjs';

test('a CV cannot be uploaded as a cover letter', () => {
  assert.throws(
    () => validateUploadPurpose('Cover Letter — Attach', 'CV.pdf'),
    /to the cover letter field/,
  );
  assert.doesNotThrow(() => validateUploadPurpose('Cover Letter — Attach', 'cover-letter-de.pdf'));
  assert.doesNotThrow(() => validateUploadPurpose('Resume/CV', 'CV.pdf'));
  assert.throws(() => validateUploadPurpose('Resume/CV', 'cover-letter.pdf'), /to the CV field/);
});

test('the document named in the middle of a file name is recognised', () => {
  assert.throws(
    () => validateUploadPurpose('Resume/CV — Upload', 'Jane_Doe_Cover_Letter.pdf'),
    /to the CV field/,
  );
  assert.throws(
    () => validateUploadPurpose('Cover Letter — Upload', 'Jane_Doe_CV_TR.pdf'),
    /to the cover letter field/,
  );
  assert.throws(
    () => validateUploadPurpose('Lebenslauf', 'Max Mustermann Anschreiben.pdf'),
    /to the CV field/,
  );
  // A word that only contains the letters is not the document.
  assert.doesNotThrow(() => validateUploadPurpose('Cover Letter', 'CVS_receipt.pdf'));
  assert.doesNotThrow(() => validateUploadPurpose('Resume/CV', 'Jane_Doe_CV_TR.pdf'));
  // A name naming both documents decides nothing.
  assert.doesNotThrow(() => validateUploadPurpose('Resume/CV', 'CV_and_Cover_Letter.pdf'));
});

test('the CV and cover letter the user chose decide their fields', () => {
  const chosen = {cv: 'documents/a.pdf', coverLetter: 'documents/b.pdf'},
    // The browser passes the path with the system separator.
    file = (key) => key.split('/').join(path.sep);
  assert.doesNotThrow(() => validateUploadRole('Resume/CV', file('documents/a.pdf'), chosen));
  assert.throws(
    () => validateUploadRole('Resume/CV', file('documents/b.pdf'), chosen),
    /is a cover letter.*documents\/a\.pdf/,
  );
  assert.throws(
    () => validateUploadRole('Lebenslauf', file('documents/c.pdf'), chosen),
    /chose documents\/a\.pdf as their CV/,
  );
  assert.throws(
    () => validateUploadRole('Cover letter', file('documents/a.pdf'), chosen),
    /cannot be uploaded to the cover letter field/,
  );
  assert.throws(
    () => validateUploadRole('Resume', file('generated/cover-letters/Acme.pdf'), {}),
    /is a cover letter/,
  );
  assert.doesNotThrow(() => validateUploadRole('Cover letter', file('documents/c.pdf'), chosen));
  // An upload that also takes other documents, one for either document and
  // a field of no known kind take any file.
  assert.doesNotThrow(() =>
    validateUploadRole('CV and other documents', file('documents/c.pdf'), chosen),
  );
  assert.doesNotThrow(() =>
    validateUploadRole('Resume/CV or cover letter', file('documents/b.pdf'), chosen),
  );
  assert.doesNotThrow(() => validateUploadRole('Certificates', file('documents/a.pdf'), chosen));
  // Without a chosen CV the agent's choice stands.
  assert.doesNotThrow(() => validateUploadRole('Resume/CV', file('documents/c.pdf'), {}));
});
