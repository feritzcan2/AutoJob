// @ts-check
// Every execute task applies the record in one pass; there is no saved draft
// or approval step. Short numbered steps: the agents reading this are not experts.
export const directRecordInstructions =
  "The user asked to apply to this record now. Steps: 1. Open the listing and reach the real application form. When the page hands the application over to another site (a link or note saying it continues on the employer's or another website), open that link and continue there: a status such as Applied that a listing site shows after this click-through only records the redirect, not a submitted application. If the page says the listing is no longer available (removed, expired, not found, no longer accepting applications), read it once more; if it still says so, call record_automation_outcome with status=closed and that exact sentence as evidence, then finish completed. When browser_open reports listingRedirect (the listing address led to another page of the site without the listing), follow its next step. If it says the user already applied to this listing, do not apply again: call record_automation_outcome with status=applied and that exact sentence as evidence, then finish completed. 2. Call browser_inspect_form on every form page (each step of a multi-step form) and list every required field and upload. 3. Answer each field from the saved profile, documents and earlierAnswers; map a saved answer to the form option with the same meaning, and use what the profile directly implies (someone who already lives in the city of the job needs no relocation; a full-time role means the standard full-time week, for example 40 hours; how you heard about the job is the site of the listing URL; whether the user worked at a company follows from the employment history in the CV). The CV, the cover letters and the other saved documents state facts as reliably as the saved profile: take every fact they state, such as contact details and profile links (LinkedIn, GitHub, website), address, education (degree, school, field, years, grade when stated), employers, titles and dates, years with a skill counted from the dates in the CV, languages and certificates. A saved note that a fact is not provided, unknown or not stated only describes the profile text: search the documents for that fact (read_scoring_profile source=documents, every nextOffset page) before treating it as missing. A yes/no or level question about experience with a technology, tool or practice is answered from the CV: yes when the CV names it, a tool of the same kind, or work that requires it (front-end work in React or Next.js means using component libraries; building APIs means designing them); the level follows from how long and in which roles the CV shows it. Ask only when nothing in the CV relates to it. A start or availability date follows from a saved notice period or start answer: count it from today (context now) and write it in the form's format. Write a short text the form asks about the user's motivation or interest in this employer yourself, from the listing, the CV and the cover letter for this record or for every application when there is one, using only facts from them. Never invent a fact. Do not ask permission for any step of this application: the request to apply already approves it. If the site asks you to register or create a candidate profile before applying, fill that form from the saved profile, accept its terms and continue without asking. Only a password the user never saved or a code sent to the user (email, SMS) needs the user: keep the tab and finish blocked naming that step (blocker category needs_login for the password, needs_code for the code). 4. Only if a required fact is in none of the saved profile, the documents and earlierAnswers, ask ONE ask_workspace_question with this recordId that contains one typed field per missing fact, each with its formField, basis and reason; fill every field its answerFromDocuments returns from those passages, then finish blocked; the answer resumes this application. Leave an optional cover letter field (upload or text box) empty; do not ask about it. A cover letter field that is required (marked required, or named by the page after a submit) gets a cover letter: never write one yourself and never put the CV there. Without an approved cover letter for this record, fill the other fields, call request_cover_letter and do what its result says next (finish blocked, or wait_for_cover_letter); the app refuses the submit while a required cover letter field is empty. 5. Fill the form, upload the documents from the workspace documents folder, tick consents the saved application policy allows. 6. Call reserve_automation_action, then click the final submit button once. 7. Read the fresh page and call record_automation_outcome: completed when the site that received the form confirms, otherwise uncertain. If the site then asks for a code sent to the user's email or phone, never type a guessed code: record uncertain and finish blocked with blocker category needs_code; the app reports a technical error and the record can be sent again. Never click submit twice; an unclear result is uncertain, not a retry. record_automation_result is optional notes, not a requirement.";

export const recordOperationDefaults = {
  score: {
    label: 'Score',
    runningLabel: 'Scoring',
    instructions:
      'Assess only the assigned record. Read its full live detail (keep any retained form intact), the saved criteria.ranking, facts and documents, and follow scoringPolicy.instructions. Save an integer score 0–100 with record_automation_score; eligibility and reasons are optional extras. If the detail cannot be read, save status=unavailable with score=null and the observed reason. Do not change proposals, fill forms, upload or submit. Finish after saving.',
    successCriteria:
      'A score from this run is saved with record_automation_score; inaccessible details are recorded as unavailable without a fabricated score.',
  },
  prepare: {
    label: 'Prepare action',
    runningLabel: 'Preparing',
    instructions:
      'Inspect the assigned record and the actual destination form. Prepare the complete intended action using saved criteria and verified personal facts. Include the destination, all answers, document paths and any commitments in the proposal. Ask missing facts with ask_workspace_question and this recordId. Save the proposal with record_automation_result. Do not submit, send, book or create an external commitment.',
  },
  execute: {
    label: 'Run',
    runningLabel: 'Running',
    instructions: directRecordInstructions,
  },
};

// Every workspace scores its records. The setup agent writes the rubric for the
// workspace's own goal; templates do not define scoring criteria themselves.
export const scoringFields = [
  {
    id: 'hard_rules',
    section: 'rules',
    label: 'Elimination rules',
    question:
      'Conditions every record must meet, one per rule, and what to do when a listing does not mention it. The setup agent proposes them.',
    required: false,
    type: 'rules',
  },
  {
    id: 'ranking',
    section: 'rules',
    label: 'Scoring criteria',
    question:
      'Which criteria should records be scored by, 0–100? The setup agent suggests them; free text.',
    required: false,
    type: 'text',
  },
  {
    id: 'score_threshold',
    section: 'actions',
    // Shown only for automatic actions.
    forMode: 'auto',
    label: 'Minimum score for automatic action',
    question: 'Lowest score for automatic action, 1–100 (default 70)',
    required: false,
    type: 'number',
  },
  {
    id: 'auto_apply_unverified',
    section: 'actions',
    // The profile page shows it as a checkbox under Find and apply.
    forMode: 'unverified',
    label: 'Also apply to held listings',
    question:
      'apply: Find and apply also applies to listings whose required criteria the listing does not state (held by an elimination rule); a criterion the listing contradicts still blocks. Empty: off.',
    required: false,
    type: 'choice',
    options: ['apply'],
  },
  {
    id: 'auto_contacts',
    section: 'actions',
    // The profile page shows it as a checkbox under Action permission.
    forMode: 'contacts',
    label: 'Find contacts automatically',
    question:
      'find: every new record that reaches the minimum score gets one LinkedIn contact search; the user approves each note before it is sent. Empty: off.',
    required: false,
    type: 'choice',
    options: ['find'],
  },
  {
    id: 'save_score_threshold',
    section: 'board',
    label: 'Minimum score to save',
    question:
      'New results below this score are not saved. 0–100; leave empty to keep results regardless of score.',
    required: false,
    type: 'number',
  },
];
// 'find' or null. 'true' and 'find_and_send' are earlier saved forms; the
// automatic search never sends (LinkedIn restricts automated messages).
export const autoContactsMode = (criteria) =>
  ['find', 'true', 'find_and_send'].includes(criteria?.auto_contacts) ? 'find' : null;
export const autoApplyUnverified = (criteria) => criteria?.auto_apply_unverified === 'apply';
export const withScoringFields = (fields) => [
  ...fields,
  ...scoringFields.filter((field) => !fields.some((f) => f.id === field.id)),
];

export function normalizeRecordOperations(input, driver) {
  if (driver.id !== 'browser') return {};
  if (input != null && input !== false && (typeof input !== 'object' || Array.isArray(input)))
    throw Error('Invalid record operations');
  const result = {};
  // Templates saved by earlier versions may still define verify, which is turned off.
  for (const key of Object.keys(input || {}))
    if (key !== 'verify' && !Object.hasOwn(recordOperationDefaults, key))
      throw Error('Unknown record operation');
  for (const [kind, defaults] of Object.entries(recordOperationDefaults)) {
    // Templates may switch off outgoing operations, never scoring.
    if (kind !== 'score' && (input === false || input?.[kind] === false)) {
      result[kind] = false;
      continue;
    }
    const saved = {...defaults, ...(input?.[kind] || {})};
    for (const key of ['label', 'runningLabel', 'instructions'])
      if (
        typeof saved[key] !== 'string' ||
        !saved[key].trim() ||
        saved[key].length > (key === 'instructions' ? 6000 : 100)
      )
        throw Error('Invalid record operation ' + key);
    const successCriteria =
      saved.successCriteria ??
      'Save fresh observed confirmation of the intended outcome. A click or lack of an error is not confirmation.';
    if (
      typeof successCriteria !== 'string' ||
      !successCriteria.trim() ||
      successCriteria.length > 2000
    )
      throw Error('Invalid operation success criteria');
    result[kind] = {
      kind,
      id: 'record-' + kind,
      label: saved.label,
      runningLabel: saved.runningLabel,
      instructions: saved.instructions,
      successCriteria,
      scope: 'record',
      effect: kind === 'execute' ? 'write' : kind === 'prepare' ? 'prepare' : 'read',
      capability:
        kind === 'execute'
          ? 'browser.act'
          : kind === 'prepare'
            ? 'browser.prepare'
            : kind === 'score'
              ? 'browser.evaluate'
              : 'browser.observe',
      after: [],
    };
  }
  return result;
}
