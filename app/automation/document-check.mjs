// @ts-check
// Checks the fields of a record question against the user's documents before
// the user sees them. The agent says why each field needs the user (basis);
// the app searches the full document text for the words of the field and the
// words the agent looked for. A field whose words the documents contain goes
// back to the agent with those passages instead of to the user. Local text
// search only: no model call, no page read, the same for every CV and form.

export const FIELD_BASES = ['not_a_document_fact', 'not_in_documents', 'unclear_in_documents'];
// Form field types whose answer is one of the page's options.
const CHOICE_TYPES = new Set([
  'combobox',
  'picker',
  'select-one',
  'select-multiple',
  'radio',
  'checkbox',
  'listbox',
]);
// Words that say nothing about the asked fact; a field is never matched by them.
const STOP = new Set(
  (
    'a an and are as at be been by can could did do does for from had has have how i if in into ' +
    'is it its me my no not of on or our please select choose that the their them this to was we ' +
    'were what when where which who will with would you your yes per e.g eg etc any each other ' +
    'than then there these those also only about over under more most less such own during ' +
    'while after before since use using used via even though although anyway still just very ' +
    'much many some all both either neither whether because so too again yet'
  ).split(' '),
);
// Form wording around a question; two of them never make a match.
const GENERIC = new Set(
  (
    'experience experienc year years level option best describe describes question answer ' +
    'current form field professional total number work'
  ).split(' '),
);
// A rough English stem so "engineering" meets "engineer" and "services" meets
// "service"; words of other languages are compared as written.
function stem(word) {
  let w = word.replace(/['’]s$/, '');
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
  else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}
function tokens(text) {
  const result = [];
  for (const m of String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .matchAll(/[\p{L}\p{N}+#]+(?:['’][\p{L}]+)?/gu))
    result.push({word: m[0], stem: stem(m[0]), start: m.index, end: m.index + m[0].length});
  return result;
}
const content = (list) => list.filter((t) => !STOP.has(t.word) && t.word.length > 1);
// The document as content words, indexed by stem for quick phrase lookups.
export function documentIndex(text) {
  const all = tokens(text),
    words = content(all),
    at = new Map();
  words.forEach((t, i) => {
    if (!at.has(t.stem)) at.set(t.stem, []);
    at.get(t.stem).push(i);
  });
  return {text: String(text ?? ''), all, words, at};
}
// Positions in index.words where the stems follow each other.
function phraseHits(index, stems) {
  if (!stems.length) return [];
  return (index.at.get(stems[0]) ?? []).filter((i) =>
    stems.every((s, k) => index.words[i + k]?.stem === s),
  );
}
function passage(index, from, to) {
  const text = index.text;
  let start = Math.max(0, index.words[from].start - 160),
    end = Math.min(text.length, index.words[to].end + 160);
  while (start > 0 && /\S/.test(text[start - 1])) start--;
  while (end < text.length && /\S/.test(text[end])) end++;
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}
// Adjacent meaningful word pairs of a field's wording ("high school",
// "software engineer"); a pair of generic form words never counts.
function wordingPairs(text) {
  const words = content(tokens(text)).filter((t) => t.word.length > 2);
  // A one-word label ("Nationality") is its own phrase.
  if (words.length === 1) return words[0].word.length > 4 ? [[words[0].stem]] : [];
  const pairs = [];
  for (let i = 0; i + 1 < words.length; i++)
    if (!(GENERIC.has(words[i].word) && GENERIC.has(words[i + 1].word)))
      pairs.push([words[i].stem, words[i + 1].stem]);
  return pairs;
}
// Whether the quote is in the documents, compared word by word so the spacing
// of a PDF text layer does not matter.
export function quoteInDocuments(index, quote) {
  const q = tokens(quote).map((t) => t.stem);
  if (q.length >= 2) {
    const all = index.all;
    for (let i = 0; i + q.length <= all.length; i++)
      if (q.every((s, k) => all[i + k].stem === s)) return true;
  }
  // A number, address or name the text layer spaces or punctuates differently
  // ("0172 701" for "0172701"): compared as letters and digits only.
  const short = compact(quote);
  return short.length >= 6 && (index.compact ??= compact(index.text)).includes(short);
}
const compact = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
const normal = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[*:?]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
// The inspected form field a question field asks about: named by formField, or
// the one whose label or question the field's label contains (or the reverse).
export function linkedFormField(field, formFields) {
  const wanted = normal(field.formField),
    label = normal(field.label);
  const texts = (f) => [normal(f.label), normal(f.question)].filter((t) => t.length >= 8);
  if (wanted) return formFields.find((f) => texts(f).includes(wanted)) ?? null;
  return (
    formFields.find((f) => texts(f).some((t) => label.includes(t) || t.includes(label))) ?? null
  );
}
const formOptions = (f) =>
  Array.isArray(f.options)
    ? [...new Set(f.options.map((o) => (typeof o === 'string' ? o : o?.option)).filter(Boolean))]
    : [];

// Splits a record question into the fields the user is asked and the fields the
// documents already speak about. Throws for a field the agent must correct: a
// dropdown asked as free text, or an unclear_in_documents quote the documents
// do not contain.
export function checkQuestionFields(fields, documentText, formFields = []) {
  const index = documentText?.trim() ? documentIndex(documentText) : null,
    ask = [],
    fromDocuments = [],
    errors = [];
  for (const field of fields) {
    const {searched = [], quote, formField, ...asked} = field,
      basis = field.basis ?? 'not_in_documents';
    const form = linkedFormField(field, formFields);
    if (form && CHOICE_TYPES.has(form.type)) {
      if (['text', 'number', 'date'].includes(asked.type)) {
        errors.push(
          `${field.id}: the form field "${form.question ?? form.label}" is a choice (${form.type}). Ask it as select (multiselect when several may be chosen) with the form's own options, listing a dropdown first with browser_interact options, or as boolean for a single yes/no box.`,
        );
        continue;
      }
      const options = formOptions(form);
      if (
        ['select', 'multiselect'].includes(asked.type) &&
        options.length >= 2 &&
        options.length <= 20
      )
        asked.options = options;
    }
    if (!index) {
      ask.push(asked);
      continue;
    }
    if (basis === 'unclear_in_documents') {
      if (typeof quote !== 'string' || !quoteInDocuments(index, quote)) {
        errors.push(
          `${field.id}: basis unclear_in_documents needs quote, the exact document text closest to the answer (read_scoring_profile source=documents). Copy it as written; if the documents say nothing about it, use basis not_in_documents.`,
        );
        continue;
      }
      ask.push(asked);
      continue;
    }
    // Phrases the agent searched for, then the wording of the field and of the
    // form field it asks about. A decision, consent or preference is no CV fact:
    // its wording ("apply even though …") would only meet unrelated letter lines,
    // so only the agent's own search words are checked for it.
    const phrases = [
      ...searched.map((s) => content(tokens(s)).map((t) => t.stem)).filter((s) => s.length),
      ...(basis === 'not_a_document_fact'
        ? []
        : wordingPairs([field.label, form?.label, form?.question].filter(Boolean).join(' \n '))),
    ];
    const passages = [],
      seen = [];
    for (const stems of phrases)
      for (const i of phraseHits(index, stems)) {
        if (seen.some((j) => Math.abs(j - i) < 30)) continue;
        seen.push(i);
        passages.push(passage(index, i, i + stems.length - 1));
        if (passages.length >= 3) break;
      }
    if (passages.length)
      fromDocuments.push({
        fieldId: field.id,
        label: asked.label,
        ...(asked.options ? {options: asked.options} : {}),
        passages,
      });
    else ask.push(asked);
  }
  if (errors.length) throw Error(errors.join('\n'));
  return {ask, fromDocuments};
}

export const FROM_DOCUMENTS_RULE =
  'These fields were not asked: the documents contain the passages shown. Answer each from them like the profile: pick the form option that matches (a title or role picks its seniority; years with a skill or kind of work are counted from the dates of the jobs that show it; a tool, practice or kind of work the passages show means yes). Fill them on the form now. Only when a passage is about something else, ask that field again with basis unclear_in_documents and the passage text as quote; it joins the question already open for this record.';
