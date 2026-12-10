import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {setCvFile} from '../app/automation/cv-file.mjs';
import {setCoverLetterFile} from '../app/automation/cover-letters.mjs';

const store = (value = {}) => {
  let saved = value;
  return {get: () => saved, put: (next) => (saved = next)};
};

test('the user chooses one of their own documents as the CV', () => {
  const db = store(),
    documents = [path.join('documents', 'a.pdf'), 'documents/b.pdf'];
  assert.throws(() => setCvFile(db, 'w', 'documents/x.pdf', documents), /documents you added/);
  assert.throws(
    () => setCvFile(db, 'w', 'generated/cover-letters/a.pdf', ['generated/cover-letters/a.pdf']),
    /documents you added/,
  );
  // The list may use the system separator; the setting keeps forward slashes.
  setCvFile(db, 'w', path.join('documents', 'a.pdf'), documents);
  assert.equal(db.get().cvFile, 'documents/a.pdf');
  setCvFile(db, 'w', null, documents);
  assert.equal(db.get().cvFile, null);
});

test('one document is never both the CV and the cover letter', () => {
  const documents = ['documents/a.pdf', 'documents/b.pdf'],
    db = store({coverLetterFile: 'documents/b.pdf'});
  assert.throws(() => setCvFile(db, 'w', 'documents/b.pdf', documents), /cover letter/);
  setCvFile(db, 'w', 'documents/a.pdf', documents);
  assert.throws(() => setCoverLetterFile(db, 'w', 'documents/a.pdf', documents), /your CV/);
  setCoverLetterFile(db, 'w', 'documents/b.pdf', documents);
  assert.equal(db.get().coverLetterFile, 'documents/b.pdf');
});
