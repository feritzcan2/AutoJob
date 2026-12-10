import path from 'node:path';
import {readFile} from 'node:fs/promises';
// A hidden native file input is usable only through a rendered associated UI.
export function uploadDetails(e) {
  const shown = (n) =>
    n?.isConnected &&
    !n.closest('[inert],[aria-hidden="true"]') &&
    n.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
  const rendered = (n) =>
    shown(n) && n.getBoundingClientRect().width > 1 && n.getBoundingClientRect().height > 1;
  if (!e.isConnected || e.disabled) return null;
  if (e.closest('[inert],[aria-hidden="true"]')) return null;
  const root = e.getRootNode();
  // A shadow host may have no size of its own while a positioned dialog inside
  // it is on screen; the input's own UI below must still be rendered.
  // A display:contents host has no box at all; its nearest boxed ancestor decides.
  const hostShown = (h) => {
    let n = h;
    while (n && getComputedStyle(n).display === 'contents')
      n = n.parentElement ?? n.getRootNode().host;
    return !h.closest('[inert],[aria-hidden="true"]') && (!n || shown(n));
  };
  for (let h = root.host; h; h = h.getRootNode().host) if (!hostShown(h)) return null;
  const labels = [...(e.labels ?? [])];
  const refs = (e.getAttribute('aria-labelledby') || '')
    .split(/\s+/)
    .map((id) => root.getElementById?.(id))
    .filter(Boolean);
  const linked = e.id
    ? [...root.querySelectorAll('[aria-controls]')].filter((n) =>
        n.getAttribute('aria-controls').split(/\s+/).includes(e.id),
      )
    : [];
  // A drop zone drawn by its box with the input laid over it fully transparent:
  // the input itself has the box's size and takes the click.
  const sized = (n) => n.getBoundingClientRect().width > 1 && n.getBoundingClientRect().height > 1;
  let localTrigger =
    e.checkVisibility({checkVisibilityCSS: true}) &&
    sized(e) &&
    Boolean(e.parentElement) &&
    rendered(e.parentElement);
  for (
    let p = e.parentElement, depth = 0;
    p && depth < 4 && !p.matches('form,body');
    p = p.parentElement, depth++
  ) {
    if (p.querySelectorAll('input[type=file]').length !== 1) break;
    // A drop zone: the focusable or clickable box around a hidden input.
    localTrigger ||= rendered(p) && (p.tabIndex >= 0 || p.matches('label,[role=button]'));
    localTrigger ||= [...p.querySelectorAll('button,[role=button],a,[role=link]')].some(
      (n) =>
        rendered(n) &&
        /upload|attach|browse|select files?|choose files?|resume|cv|hochladen|anhängen|anfügen|dateien? auswählen|yükle|add file|datei hinzufügen|dosya ekle/i.test(
          n.textContent || n.getAttribute('aria-label') || '',
        ),
    );
  }
  if (!rendered(e) && ![...labels, ...refs, ...linked].some(rendered) && !localTrigger) return null;
  const explicit =
    e.getAttribute('aria-label') ||
    refs.map((n) => n.textContent.trim()).join(' ') ||
    labels.map((l) => l.innerText).join(' ') ||
    e.name ||
    'File upload';
  // Short text around the input (its group's name, often a few levels up)
  // tells a CV field from a cover-letter field.
  let context = '';
  for (
    let p = e.parentElement, depth = 0;
    p && depth < 6 && !p.matches('form,body');
    p = p.parentElement, depth++
  ) {
    const text = (p.innerText || '').replace(/\s+/g, ' ').trim();
    if (text.length > 200) continue;
    const cv = /\b(?:resume|résumé|curriculum vitae|cv)\b/i.test(text),
      letter = /cover\s*letter|anschreiben|ön\s*yazı/i.test(text);
    if (cv !== letter) {
      context = cv ? 'Resume/CV' : 'Cover Letter';
      break;
    }
  }
  return {
    label:
      context &&
      !/\b(?:resume|résumé|curriculum vitae|cv)\b|cover\s*letter|anschreiben|ön\s*yazı/i.test(
        explicit,
      )
        ? `${context} — ${explicit}`
        : explicit,
    accept: e.accept,
    multiple: e.multiple,
  };
}

// Resolve only a known native file input and its rendered local trigger.
// An ordinary button elsewhere in a large form must never be intercepted.
export function isUploadTrigger({input, node}) {
  const target = window.__jevFast?.nodes.get(node);
  if (!target || !input.isConnected) return false;
  if (input === target || [...(input.labels ?? [])].some((label) => label.contains(target)))
    return true;
  if (
    !/^(select files?|choose files?|browse|upload(?: file)?|attach(?: file)?|dosya seç|dateien? auswählen)$/i.test(
      (target.innerText || target.getAttribute('aria-label') || '').trim(),
    )
  )
    return false;
  for (
    let p = input.parentElement, depth = 0;
    p && depth < 4 && !p.matches('form,body');
    p = p.parentElement, depth++
  ) {
    if (p.querySelectorAll('input[type=file]').length !== 1) return false;
    if (p.contains(target)) return true;
  }
  return false;
}

// The file input an upload button stands for: the input itself, the input of
// its label or aria-controls, or the only file input in the nearest box
// around the button, looking through open shadow roots. Runs in the page.
export function associatedFileInput(node) {
  const target = window.__jevFast?.nodes.get(node);
  if (!target?.isConnected) return null;
  const isFile = (e) => e instanceof HTMLInputElement && e.type === 'file' && !e.disabled;
  const deep = (root, found = []) => {
    for (const e of root.querySelectorAll('*')) {
      if (isFile(e)) found.push(e);
      if (e.shadowRoot) deep(e.shadowRoot, found);
    }
    return found;
  };
  if (isFile(target)) return target;
  const label = target.closest('label');
  if (label && isFile(label.control)) return label.control;
  const root = target.getRootNode();
  for (const id of (target.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)) {
    const e = root.getElementById?.(id);
    if (isFile(e)) return e;
  }
  for (let p = target, depth = 0; p && depth < 8; depth++) {
    const inputs = deep(p);
    if (inputs.length === 1) return inputs[0];
    // Several file fields around the button: none of them is its own.
    if (inputs.length > 1 || p.matches('form,body,dialog,[role=dialog]')) return null;
    p = p.parentElement ?? p.getRootNode().host ?? null;
  }
  return null;
}

// Third-party form vocabulary for a CV field, a cover letter field and an
// upload that takes any further document. Matched only against field labels.
const CV_FIELD = /\b(?:resume|résumé|curriculum vitae|cv|lebenslauf)\b|özgeçmiş/i,
  LETTER_FIELD = /cover\s*letter|anschreiben|ön\s*yazı/i,
  OTHER_FIELD =
    /\b(?:other|additional|further|supporting)\b|sonstige|weitere|zusätzliche|anlagen|diğer/i;

// File name words, separated by spaces, dots, dashes or underscores anywhere
// in the name ("Jane_Doe_CV_EN", "Max-Cover-Letter").
const words = (filename) =>
  ` ${filename
    .replace(/\.[^.]+$/, '')
    .replace(/[\s._-]+/g, ' ')
    .toLowerCase()} `;
const CV_NAME = / (?:cv|resume|résumé|lebenslauf|curriculum vitae|özgeçmiş) /,
  LETTER_NAME = / (?:cover ?letter|anschreiben|ön ?yazı) /;

export function validateUploadPurpose(label, filename) {
  const name = words(filename),
    letterField = LETTER_FIELD.test(label),
    cvField = CV_FIELD.test(label),
    cvName = CV_NAME.test(name),
    letterName = LETTER_NAME.test(name);
  // One field for either document ("Resume/CV or cover letter") takes both,
  // and a name naming both documents says nothing.
  if ((letterField && cvField) || (cvName && letterName)) return;
  if (letterField && cvName)
    throw Error(
      'A CV file cannot be uploaded to the cover letter field; choose the correct cover letter document.',
    );
  if (cvField && letterName)
    throw Error(
      'A cover letter file cannot be uploaded to the CV field; choose the correct CV document.',
    );
}

// The documents the user chose decide a CV or cover letter field, whatever
// their file names: a CV field takes only the chosen CV (an upload that also
// takes other documents takes any), and a cover letter field never takes it.
// `relative` is the file's path in the workspace; `chosen` holds the
// workspace paths of the user's CV and cover letter for every application.
export function validateUploadRole(label, relative, {cv = null, coverLetter = null} = {}) {
  const key = relative.split(path.sep).join('/'),
    cvField = CV_FIELD.test(label),
    letterField = LETTER_FIELD.test(label);
  if (cvField === letterField) return;
  const isCv = key === cv,
    // Letters the app wrote live under cover-letters/ in generated/ or, saved
    // earlier, in documents/.
    isLetter = key === coverLetter || /^(?:generated|documents)\/cover-letters\//.test(key);
  if (letterField && isCv)
    throw Error(
      `${key} is the CV the user chose; it cannot be uploaded to the cover letter field.`,
    );
  if (cvField && isLetter)
    throw Error(
      `${key} is a cover letter; it cannot be uploaded to the CV field. Upload the user's CV${cv ? ` ${cv}` : ''}.`,
    );
  if (cvField && cv && !isCv && !OTHER_FIELD.test(label))
    throw Error(`The user chose ${cv} as their CV. Upload that file to this CV field.`);
}

// Playwright refuses in-memory files of 50 MB or more.
const BUFFER_LIMIT = 50 * 1024 * 1024;

// The name the page receives: the document's upload name, unless sending it
// under that name would need an in-memory copy above Playwright's limit; such
// a file keeps its stored name.
export function receivedName(file, name, size) {
  return name && size < BUFFER_LIMIT ? name : path.basename(file);
}

// What to hand to setInputFiles / FileChooser.setFiles so the page receives
// the file under that name. A file whose stored name is already that name is
// passed by path, unchanged; otherwise its bytes go under the new name (no
// temporary copy is written).
export async function uploadFile(file, name) {
  if (!name || name === path.basename(file)) return file;
  return {name, buffer: await readFile(file)};
}

// FNV-1a over a file's bytes. The page computes the same in selectedFileMatches;
// crypto.subtle is missing on pages that are not a secure context (http).
export function fileFingerprint(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
  return hash >>> 0;
}

// Whether the single file selected in the input has the content of file. A
// renamed upload carries its bytes but not the file's modification time, so
// name and size alone cannot tell two documents with the same name apart.
export async function selectedFileMatches(input, file) {
  const selected = await input.evaluate(async (e) => {
    if (e.files.length !== 1) return null;
    const bytes = new Uint8Array(await e.files[0].arrayBuffer());
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
    return hash >>> 0;
  });
  return selected === fileFingerprint(await readFile(file));
}
