// @ts-check
import {captchaProvider} from '../captcha/provider.mjs';

// A form's CAPTCHA is its last step: every other field is filled first, then
// the CAPTCHA is solved, then submit is clicked once. These gates hold that
// order from the page's own state, whatever the agent planned.

// Page vocabulary of a CAPTCHA widget's own control, never of the site's form.
const CAPTCHA_LABEL =
  /captcha|i(?:'|’)?m not a robot|ich bin kein roboter|ben robot değilim|je ne suis pas un robot|no soy un robot|verify (?:that )?you(?:'re| are) (?:a )?human/i;

// Required fields of the current form step still to fill, the CAPTCHA aside.
export function fieldsBeforeCaptcha(form) {
  return (form?.missingRequired ?? []).filter(
    (f) =>
      !(f.frameUrl && captchaProvider(f.frameUrl)) &&
      !CAPTCHA_LABEL.test(`${f.label ?? ''} ${f.question ?? ''}`),
  );
}

const fieldNames = (fields) =>
  fields
    .slice(0, 12)
    .map((f) => JSON.stringify(String(f.question ?? f.label ?? f.type ?? 'field').slice(0, 80)))
    .join(', ') + (fields.length > 12 ? ` and ${fields.length - 12} more` : '');

// The user is asked about a form's CAPTCHA only when nothing else is left.
export function captchaQuestionTooEarly(fields) {
  return fields.length
    ? `The CAPTCHA is the form's last step, so the user is not asked about it yet. Required fields are still empty: ${fieldNames(fields)}. Fill them from the saved facts first (ask the user with blocker category needs_answer only for a fact they alone know), check them with browser_inspect_form, then report the CAPTCHA.`
    : null;
}

// Submit is clicked only after the CAPTCHA on the page is solved.
export function submitBeforeCaptcha(verification, label) {
  if (verification?.state !== 'required') return null;
  const name = JSON.stringify(String(label ?? '').slice(0, 80));
  return `${name} was not clicked: the page still shows an unsolved CAPTCHA (${String(verification.evidence ?? 'verification').slice(0, 200)}). Nothing was sent. With every other field filled, solve the CAPTCHA before submit: click a visible verification checkbox once, otherwise call finish_automation_run with status=blocked and blocker category verification so the user solves it on the open tab. Click submit once after the page shows it solved.`;
}
