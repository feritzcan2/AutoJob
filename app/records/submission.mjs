// @ts-check
// The final submit click of an application is the one browser action that
// cannot be undone. The app, not the agent's prompt, enforces three rules
// around it: only an execute task may click it, a reservation must exist
// first, and it is clicked once. After the click the fresh page is classified
// with site-independent wording so the outcome is recorded from evidence.

const SUBMIT_LABEL =
  /\b(submit|send|absenden|abschicken|abgeben|senden|gönder|envoyer|enviar|invia|verzenden)\b/i;
const NOT_SUBMIT = /\b(cancel|back|previous|zurück|abbrechen|iptal|geri|search|suche|ara)\b/i;

const CONFIRMED =
  /thank you for (?:applying|your application|submitting)|application (?:has been |was )?(?:submitted|received|sent)|(?:we|we've|we have) received your application|successfully (?:submitted|applied|sent)|your application is submitted|bewerbung (?:wurde |ist )?(?:erfolgreich )?(?:gesendet|abgeschickt|eingegangen|übermittelt|abgesendet)|vielen dank für (?:ihre|deine) bewerbung|başvuru(?:nuz|n)? (?:alındı|gönderildi|iletildi|tamamlandı)|candidature (?:envoyée|a été envoyée)|solicitud enviada/i;
const FAILED =
  /error (?:submitting|sending)|submission (?:failed|error)|failed to (?:submit|send)|(?:could not|couldn['’]t) (?:be )?(?:submit|submitted|send|sent)|unable to submit|something went wrong|schiefgelaufen|fehler beim (?:senden|absenden|übermitteln)|konnte nicht (?:gesendet|übermittelt) werden|gönderilemedi|bir hata oluştu|gönderim başarısız/i;
// The site refused a second application for the same role: nothing new was
// sent, and the earlier application stands. Checked before a confirmation,
// since such a notice often opens with "Thank you for your application".
const ALREADY =
  /(?:has not been|was not|wasn't|have not been|could not be) submitted (?:as|because|since) you (?:have )?already|already (?:submitted an application|applied (?:for|to) this)|bereits (?:auf diese stelle )?beworben|bereits eine bewerbung (?:für|auf)|zaten başvur/i;
// The site refused the form because the email already belongs to an account
// and asks the user to sign in: nothing was sent.
const ACCOUNT =
  /(?:already (?:found |have |has )?an? (?:account|profile)|account (?:already )?exists|(?:konto|benutzerkonto|profil) (?:mit dieser e-mail(?:-adresse)? )?(?:existiert|ist bereits vorhanden)|bereits ein (?:konto|benutzerkonto|profil)|zaten (?:bir )?hesab)/i;
// The site holds the application until the user confirms it with a link or
// code sent by email or phone: the user finishes it in their mailbox or on the
// open tab. Checked before a confirmation, since such a page often thanks the
// applicant first.
const VERIFY =
  /verify your (?:e-?mail|email address|phone)|(?:verification|security|confirmation) code (?:(?:was|has been|is) )?sent|(?:sent|emailed) (?:you )?an? (?:verification|security) (?:code|link|e-?mail)|(?:click|use|open) the (?:verification|confirmation) link|enter (?:the|your) (?:verification|security) code|to (?:complete|finish|confirm) your application,? (?:please )?(?:click|check|verify|confirm)|bestätige(?:n sie)? (?:deine|ihre) e-mail|bestätigungslink|(?:bestätigungs|sicherheits|verifizierungs)code (?:wurde )?(?:an|gesendet)|e-posta(?:nızı|nı)? doğrula|doğrulama (?:kodu|bağlantısı) gönderildi/i;
const VALIDATION =
  /\b(?:is required|required field|this field is required|please (?:fill|complete|enter|select|upload|provide)|pflichtfeld|bitte (?:ausfüllen|auswählen|eingeben)|zorunlu alan|lütfen (?:doldurun|seçin|girin))\b/i;

// Evidence that says the site holds an application for this role: its
// confirmation, or its refusal of a second one.
export const confirmsApplication = (text) => {
  const value = String(text ?? '');
  return CONFIRMED.test(value) || ALREADY.test(value);
};

// "Submit application for Senior Software Engineer" is a button name; a
// longer one is the text of a question (a radio group or option rendered as a
// button), whatever words it contains.
export const SUBMIT_LABEL_WORDS = 10;
export const buttonSized = (label) =>
  String(label ?? '')
    .trim()
    .split(/\s+/).length <= SUBMIT_LABEL_WORDS;

export function isSubmitLabel(label) {
  const text = String(label ?? '').trim();
  return Boolean(text) && buttonSized(text) && SUBMIT_LABEL.test(text) && !NOT_SUBMIT.test(text);
}

// The worker snapshot text is "Page URL: …\n<page JSON>" with clickTargets.
export function clickTargetLabel(snapshot, ref) {
  // An unchanged page keeps its earlier text but carries the fresh targets.
  const text = snapshot?.targetsText ?? snapshot?.text;
  if (typeof text !== 'string' || !ref) return null;
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      const page = JSON.parse(text.slice(start));
      const target = (page.clickTargets ?? []).find((t) => t?.targetId === ref);
      if (target) return target.label ?? null;
    } catch {}
  }
  const escaped = String(ref).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    match = new RegExp(`"targetId":"${escaped}","label":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  return match ? match[1] : null;
}

// The worker snapshot text is "Page URL: …\n<page JSON>"; the rendered page
// text and the field maps live inside that JSON.
function pageOf(text) {
  const raw = String(text ?? ''),
    start = raw.indexOf('{');
  if (start >= 0)
    try {
      const page = JSON.parse(raw.slice(start));
      if (page && typeof page === 'object') return page;
    } catch {}
  return null;
}
const renderedLines = (text) => {
  const page = pageOf(text),
    body = typeof page?.text === 'string' ? page.text : String(text ?? '');
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
};
const fieldCount = (text) => {
  const page = pageOf(text);
  return page ? (page.fillFields?.length ?? 0) + (page.uploads?.length ?? 0) : null;
};

// Classify the page after the submit click from wording that is new since the
// click: a survey's own "please select all that apply" or a "required" marker
// that was already on the form is not the site's reaction to the click.
export function classifySubmission(text, before = '') {
  const lines = renderedLines(text),
    previous = new Set(before ? renderedLines(before) : []),
    fresh = previous.size ? lines.filter((line) => !previous.has(line)) : lines;
  const beforeFields = before ? fieldCount(before) : null,
    afterFields = fieldCount(text),
    formGone = Boolean(beforeFields && afterFields === 0);
  /** @type {[string, RegExp][]} */
  const patterns = [
    ['already', ALREADY],
    ['verify', VERIFY],
    ['confirmed', CONFIRMED],
    ['account', ACCOUNT],
    ['error', FAILED],
    ['validation', VALIDATION],
  ];
  for (const [outcome, pattern] of patterns) {
    const line = fresh.find((candidate) => pattern.test(candidate));
    if (line) return {outcome, quote: line.slice(0, 240), formGone};
  }
  return {outcome: 'unknown', quote: null, formGone};
}

// A click with the reservation held that only opened another site handed the
// application over: nothing was submitted, and the form there still needs the
// final submit. Submit clicks are not handoffs; their page is classified.
export function handoffGuidance(url) {
  return `This click opened ${new URL(url).host}, another site: it handed the application over and did not submit it. Your reservation still holds. Continue the application on this page: call browser_inspect_form, fill the form, then click its final submit button once. If this page says the listing is no longer available or not found, read it once more and call record_automation_outcome with status=closed and that exact sentence as evidence.`;
}

// Nothing was sent: the last submit click only brought a field error, the run
// asked the user for a missing form fact before any submit click, or it
// handed the application to another site after its last submit click (none,
// or one the site reported as failed).
export function submissionUnsent(run) {
  const last = run.submission;
  // The site's refusal for an existing account often shows in a dialog that
  // covers the form; the refusal itself says nothing was sent.
  if (
    ['account', 'already'].includes(last?.outcome) ||
    (last?.outcome === 'validation' && !last.formGone)
  )
    return true;
  // A question about a required field asked before any submit click.
  if (!last && run.awaitingAnswer) return true;
  if (!run.handoff) return false;
  return !last || (last.outcome === 'error' && run.handoff.at > last.at);
}

// The record as it was before a reservation that sent nothing.
export function releasedReservation(item) {
  const {reservedFrom, ...rest} = item;
  return {...rest, status: reservedFrom ?? 'found'};
}

// Throws the agent-facing reason when the click must not happen.
export function assertSubmitAllowed(run, label) {
  const name = JSON.stringify(String(label ?? '').slice(0, 80));
  if (run.recordOperation !== 'execute')
    throw Error(
      `${name} may be a submit button. Only an application (execute) task may submit; do not click it in this task.`,
    );
  if (!run.actionId)
    throw Error(
      `${name} may be a submit button. Call reserve_automation_action first, then click this button once.`,
    );
  const previous = run.submission;
  if (previous?.outcome === 'already')
    throw Error(
      `${name} was refused: the site says you already applied for this role. Do not click it again; record status=applied with that sentence.`,
    );
  if (previous?.outcome === 'account' && !run.handoff)
    throw Error(
      `${name} was refused: the site has an account for this email and asks to sign in. Do not click it again. Finish blocked with blocker category needs_login; the user signs in on the open tab and the record is sent again.`,
    );
  if (previous && !submissionUnsent(run))
    throw Error(
      `Submission was already attempted (outcome: ${previous.outcome}). Do not click again. Read the page and record it with record_automation_outcome: completed if a confirmation is visible, otherwise uncertain.`,
    );
}

// Attached to the submit result when the page text alone did not confirm the
// submission: the visible page as the user would see it.
export const SUBMIT_SCREENSHOT_NOTE =
  'The attached image shows the visible page right after the click. Judge it together with the text: a visible confirmation message means the application went through; a visible field error means that field needs a fix. Evidence quotes come from the page text (browser_search), not from the image. If the image and the text disagree, record uncertain. Never click submit again.';

export function submissionGuidance(submission) {
  if (submission.verification)
    return 'A verification challenge (CAPTCHA) appeared after the click. Do not solve it, do not click submit again. Call record_automation_outcome with status=uncertain, then finish_automation_run with status=blocked; the app reports a technical error and the record can be sent again.';
  switch (submission.outcome) {
    case 'confirmed':
      return 'The page shows a confirmation. Call record_automation_outcome with status=completed and this quote as evidence.';
    case 'error':
      return 'The site reported a submission error. Do not click this submit again. If the page offers to continue the application on another site (the employer website), follow that link and apply there: nothing was sent, and the form there takes the final submit. Otherwise call record_automation_outcome with status=uncertain and this quote as evidence; the app reports a technical error and the record can be sent again.';
    case 'already':
      return 'The site refused this application because you already applied for this role. Nothing new was sent. Do not click submit again. Call record_automation_outcome with status=applied and this quote as evidence, then finish completed.';
    case 'account':
      return 'The site refused the form: an account with this email already exists and it asks to sign in. Nothing was sent. Do not click submit again and do not record an outcome. Finish blocked with blocker category needs_login and this quote as the reason; the user signs in on the open tab and the record is sent again.';
    case 'verify':
      return 'The site holds the application until the user confirms it with a code or link sent to their email or phone. Do not click submit again and do not record an outcome. Finish blocked with blocker category needs_code and this quote as the reason; the user completes the confirmation.';
    case 'validation':
      return 'The form reports a missing or invalid field. Fix only that field, then click submit once more.';
    default:
      return submission.formGone
        ? 'The form disappeared after the click and no error text appeared, which usually means the site accepted the submission. Read the page (browser_read, then browser_search for words like thank, received, submitted, bewerbung) for the confirmation; record completed with that quote, otherwise uncertain and say that the form closed without an error. Never click submit again.'
        : 'No confirmation or error text was found. Call browser_read with waitSeconds up to 15 (at most 4 times) for a late confirmation; then record completed only with visible confirmation, otherwise uncertain. Never click submit again.';
  }
}
