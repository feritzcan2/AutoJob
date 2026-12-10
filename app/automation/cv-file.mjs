// @ts-check
import {agentDocument, documentKey} from './artifacts.mjs';

// Workspace setting: the document the user chose as their CV. Application
// tasks upload it to every CV field, and the app refuses another file there.
// Null leaves the choice to the agent. `documents` are the paths of the
// user's own documents.
export function setCvFile(db, id, file, documents) {
  const a = db.get(id);
  if (file != null) {
    file = documentKey(String(file));
    if (agentDocument(file) || !documents.map(documentKey).includes(file))
      throw Error('Choose one of the documents you added');
    if (a.coverLetterFile === file)
      throw Error('This document is your cover letter for every application; choose another CV');
  }
  return db.put({...a, cvFile: file ?? null});
}
