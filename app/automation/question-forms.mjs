import {FIELD_BASES} from './document-check.mjs';
const string = {type: 'string', minLength: 1, maxLength: 2000};
const HARD_RULE_LINE = /^(?:accept|reject|hold) if not stated:\s*\S/i;
// Answer key the question card adds next to the field values: the ids of the
// decisions the user applies to similar listings. Field ids cannot contain "@".
export const SIMILAR_KEY = '@sameForSimilar';
// A decision the card offers to apply to similar listings.
export const similarDecision = (f) => f.type === 'boolean' && f.basis === 'not_a_document_fact';
export const questionFieldsSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 10,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'label', 'type'],
    properties: {
      id: {...string, maxLength: 64},
      label: string,
      type: {type: 'string', enum: ['text', 'boolean', 'select', 'multiselect', 'date', 'number']},
      required: {type: 'boolean'},
      help: string,
      options: {type: 'array', minItems: 2, maxItems: 20, items: {...string, maxLength: 200}},
      // Record questions: why the user must answer this field (document-check.mjs).
      basis: {type: 'string', enum: FIELD_BASES},
      reason: {...string, maxLength: 300},
      searched: {type: 'array', maxItems: 8, items: {...string, maxLength: 80}},
      quote: {...string, maxLength: 500},
      formField: {...string, maxLength: 500},
      // A yes/no decision other listings can raise too: the elimination rule a
      // No saves when the user applies it to similar listings.
      similarRule: {...string, maxLength: 300},
      // Earlier answers this field settles when they conflict: their question as
      // earlierAnswers shows it. The user's answer hides them from later tasks.
      replaces: {type: 'array', minItems: 1, maxItems: 8, items: {...string, maxLength: 200}},
    },
  },
};
// Asked when a CAPTCHA stops a record task before anything was sent; the
// answer resumes the task on the same tab.
export const CAPTCHA_SOLVED_FIELD = {
  id: 'captchaSolved',
  type: 'boolean',
  label: 'Have you solved the CAPTCHA on the open tab?',
  required: true,
  help: 'Send Yes after solving it. The agent then continues on the same tab.',
};
// Asked by earlier versions when a send ended without portal proof. Open
// questions of that kind can still be answered; the option resolves the record.
export const OUTCOME_FIELD = {
  id: 'outcome',
  type: 'select',
  label: 'Was this record submitted?',
  required: true,
  help: 'Not submitted makes the record sendable again; Submitted marks it complete.',
  options: ['Submitted', 'Not submitted, can be sent again', 'Don’t know, leave it uncertain'],
};
export function normalizeFields(fields) {
  if (fields === undefined || fields === null) return null;
  if (!Array.isArray(fields) || !fields.length || fields.length > 10)
    throw Error('A form must have 1–10 fields');
  const ids = new Set();
  return fields.map((f) => {
    if (!f || typeof f !== 'object' || !/^\w[\w-]{0,63}$/.test(f.id ?? '') || ids.has(f.id))
      throw Error('Field ids must be unique');
    ids.add(f.id);
    if (
      typeof f.label !== 'string' ||
      !f.label.trim() ||
      f.label.length > 2000 ||
      !['text', 'boolean', 'select', 'multiselect', 'date', 'number'].includes(f.type)
    )
      throw Error('Invalid form field');
    if (f.required !== undefined && typeof f.required !== 'boolean')
      throw Error('Invalid required flag');
    if (f.help !== undefined && (typeof f.help !== 'string' || f.help.length > 2000))
      throw Error('Invalid field help text');
    if (f.basis !== undefined && !FIELD_BASES.includes(f.basis)) throw Error('Invalid field basis');
    if (f.reason !== undefined && (typeof f.reason !== 'string' || f.reason.length > 300))
      throw Error('Invalid field reason');
    // A similarRule is only an offer: one that is no elimination rule, or sits on
    // a field that is no yes/no decision, is left out instead of failing the question.
    const similarRule =
      similarDecision(f) &&
      typeof f.similarRule === 'string' &&
      f.similarRule.length <= 300 &&
      HARD_RULE_LINE.test(f.similarRule.trim())
        ? f.similarRule.trim()
        : null;
    if (
      f.replaces !== undefined &&
      (!Array.isArray(f.replaces) ||
        !f.replaces.length ||
        f.replaces.length > 8 ||
        f.replaces.some((q) => typeof q !== 'string' || !q.trim() || q.length > 200))
    )
      throw Error('replaces must list 1–8 questions of earlier answers');
    // The basis and its reason stay with the question so the card can show why
    // it was asked; the search words, quote and form link only serve the check.
    const field = {
      id: f.id,
      label: f.label.trim(),
      type: f.type,
      required: f.required !== false,
      ...(f.help ? {help: f.help} : {}),
      ...(f.basis ? {basis: f.basis} : {}),
      ...(f.reason?.trim() ? {reason: f.reason.trim()} : {}),
      ...(similarRule ? {similarRule} : {}),
      ...(f.replaces ? {replaces: f.replaces.map((q) => q.trim())} : {}),
    };
    if (['select', 'multiselect'].includes(f.type)) {
      if (
        !Array.isArray(f.options) ||
        f.options.length < 2 ||
        f.options.length > 20 ||
        f.options.some((v) => typeof v !== 'string' || !v.trim() || v.length > 200) ||
        new Set(f.options).size !== f.options.length
      )
        throw Error('Unique answer options are required');
      field.options = f.options;
    }
    return field;
  });
}
export function validateAnswers(fields, values) {
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw Error('Form answers are required');
  if (Object.keys(values).some((id) => !fields.some((f) => f.id === id)))
    throw Error('Unknown answer field');
  const result = {};
  for (const f of fields) {
    const v = values[f.id],
      empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
    if (empty) {
      if (f.required) throw Error(`${f.label}: an answer is required`);
      continue;
    }
    let valid = false;
    if (f.type === 'text') valid = typeof v === 'string' && v.trim().length > 0 && v.length <= 5000;
    if (f.type === 'boolean') valid = typeof v === 'boolean';
    if (f.type === 'number') valid = typeof v === 'number' && Number.isFinite(v);
    if (f.type === 'select') valid = f.options.includes(v);
    if (f.type === 'multiselect')
      valid =
        Array.isArray(v) &&
        v.length <= f.options.length &&
        new Set(v).size === v.length &&
        v.every((item) => f.options.includes(item));
    if (f.type === 'date')
      valid =
        typeof v === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(v) &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v;
    if (!valid) throw Error(`${f.label}: a valid answer is required`);
    result[f.id] = v;
  }
  const summary = fields
    .filter((f) => Object.hasOwn(result, f.id))
    .map(
      (f) =>
        `${f.label}: ${typeof result[f.id] === 'boolean' ? (result[f.id] ? 'Yes' : 'No') : Array.isArray(result[f.id]) ? result[f.id].join(', ') : result[f.id]}`,
    )
    .join('\n');
  if (!summary || summary.length > 10000) throw Error('The answer is empty or too long');
  return {values: result, summary};
}
// Answers a notification can carry: free text, or one choice from a short list.
// Other forms and cover letters are answered in the window.
export function quickAnswer(question) {
  if (question.coverLetter) return null;
  const fields = question.fields ?? [];
  if (!fields.length) return {reply: (text) => text};
  if (fields.length !== 1) return null;
  const [field] = fields;
  if (field.type === 'text') return {reply: (text) => ({[field.id]: text})};
  if (field.type === 'number')
    return {reply: (text) => ({[field.id]: text.trim() ? Number(text.trim()) : null})};
  if (field.type === 'boolean')
    return {options: ['Yes', 'No'], choose: (option) => ({[field.id]: option === 'Yes'})};
  if (field.type === 'select' && field.options.length <= 3)
    return {options: field.options, choose: (option) => ({[field.id]: option})};
  return null;
}
