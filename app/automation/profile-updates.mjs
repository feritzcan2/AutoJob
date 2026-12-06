// @ts-check
import {planInput, missingProfileFields} from '../templates/catalog.mjs';
import {assertAutoApplyThreshold} from '../scoring/thresholds.mjs';
import {autoContactsMode} from '../records/operation-definitions.mjs';
import {normalizeHardRules} from '../../src/hard-rules.js';

const fields = ['title', 'goal', 'criteria', 'instructions', 'facts', 'mode'];
export const profilePlan = (plan) =>
  Object.fromEntries(
    fields.filter((key) => Object.hasOwn(plan, key)).map((key) => [key, plan[key]]),
  );
const fieldValue = (value) => (typeof value === 'string' ? value.trim() : (value ?? ''));
export const profileChanged = (plan, base) =>
  Object.entries(profilePlan(plan)).some(([key, value]) =>
    key === 'criteria'
      ? [...new Set([...Object.keys(value ?? {}), ...Object.keys(base.criteria ?? {})])].some(
          (field) => fieldValue(value?.[field]) !== fieldValue(base.criteria?.[field]),
        )
      : fieldValue(value) !== fieldValue(base[key]),
  );

export function queueProfileUpdate(
  db,
  id,
  input,
  {expectedRevision = undefined, queueExisting = undefined} = {},
) {
  const a = db.get(id),
    template = db.template(a.templateId);
  if (expectedRevision !== undefined && expectedRevision !== a.revision)
    throw Error('The profile changed. Review the current profile and save again.');
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !fields.includes(key))
  )
    throw Error('Invalid profile field.');
  // The board owns this live setting. Profile forms omit it, so preserve the
  // latest saved value even if the profile was opened before it changed.
  if (
    input.criteria &&
    typeof input.criteria === 'object' &&
    !Array.isArray(input.criteria) &&
    !Object.hasOwn(input.criteria, 'save_score_threshold') &&
    Object.hasOwn(a.criteria, 'save_score_threshold')
  )
    input = {
      ...input,
      criteria: {...input.criteria, save_score_threshold: a.criteria.save_score_threshold},
    };
  const plan = profilePlan({...planInput(template, input, a), mode: input.mode ?? a.mode});
  if (!['observe', 'prepare', 'auto'].includes(plan.mode)) throw Error('Invalid action permission');
  assertAutoApplyThreshold(plan);
  const missing = missingProfileFields(plan, template);
  if (missing.length) throw Error('Missing information: ' + missing.join(', '));
  if (!a.profileUpdate && a.reviewedRevision === a.revision && !profileChanged(plan, a)) return a;
  const {planDraft, ...current} = a,
    update = {plan, baseRevision: a.revision, savedAt: db.now()};
  // Switching to Find and apply: the user chose whether existing records join the queue.
  if (plan.mode === 'auto' && a.mode !== 'auto') update.queueExisting = queueExisting !== false;
  return db.put({...current, profileUpdate: update});
}

// Queueing existing records also brings back applications cancelled or
// interrupted before this save; only those that ended earlier rejoin.
function queueExistingSwitch(next, update) {
  next.autoApplyAfter = update.queueExisting ? null : update.savedAt;
  if (update.queueExisting) next.autoApplyRequeuedAt = update.savedAt;
}

// Find contacts automatically covers records saved after it was turned on, so
// switching it on does not start a search for every earlier record.
function contactsSwitch(next, a, update) {
  if (autoContactsMode(update.plan.criteria) && !autoContactsMode(a.criteria))
    next.autoContactsAfter = update.savedAt;
}

// Saving without a restart writes the profile at once and keeps the revision, so
// running tasks stay valid and finish; every later context read sees the new profile.
export function applyProfileInPlace(db, id) {
  const a = db.get(id),
    update = a.profileUpdate;
  if (!update) return false;
  if (update.baseRevision !== a.revision)
    throw Error('The saved profile version changed. Review the profile again and save.');
  const {profileUpdate, ...next} = {...a, ...profilePlan(update.plan), updatedAt: db.now()};
  if (Object.hasOwn(update, 'queueExisting')) queueExistingSwitch(next, update);
  contactsSwitch(next, a, update);
  db.put(next);
  db.event(id, 'profile_applied', {revision: a.revision, savedAt: update.savedAt, inPlace: true});
  return true;
}

export function applyProfileUpdate(db, id) {
  const a = db.get(id),
    update = a.profileUpdate;
  if (!update) return false;
  if (db.runs(id).some((run) => run.status === 'running' && run.kind !== 'interview')) return false;
  if (update.baseRevision !== a.revision)
    throw Error('The saved profile version changed. Review the profile again and save.');
  return db.store.workspaces.tasks.atomic(() => {
    db.save(id, profilePlan(update.plan), {allowConversation: true});
    db.review(id, {allowConversation: true});
    const next = db.get(id);
    // Preserve a newer proposal created after the user saved this profile.
    if (a.planDraft) next.planDraft = {...a.planDraft, baseRevision: next.revision};
    if (Object.hasOwn(update, 'queueExisting')) queueExistingSwitch(next, update);
    contactsSwitch(next, a, update);
    // Applying a profile does not start paused work. Existing tracking continues.
    if (a.status === 'enabled') Object.assign(next, {status: 'enabled', nextRunAt: db.now()});
    else if (['paused', 'blocked', 'complete'].includes(a.status))
      Object.assign(next, {status: a.status, nextRunAt: null});
    delete next.profileUpdate;
    db.put(next);
    db.event(id, 'profile_applied', {revision: next.revision, savedAt: update.savedAt});
    return true;
  });
}

// Adds one elimination rule the user chose from a question card. The profile
// changes in place, so running tasks continue and later scoring reads the rule;
// a profile update the user saved but that is not applied yet gets the rule too.
export function addHardRule(db, id, rule) {
  const a = db.get(id),
    pending = a.profileUpdate,
    criteria = pending?.plan.criteria ?? a.criteria,
    current = String(criteria?.hard_rules ?? '').trim(),
    lines = current.split('\n').map((line) => line.trim().toLowerCase());
  if (lines.includes(rule.trim().toLowerCase())) return false;
  const hardRules = normalizeHardRules([current, rule.trim()].filter(Boolean).join('\n'));
  if (pending) {
    db.put({
      ...a,
      profileUpdate: {
        ...pending,
        plan: {...pending.plan, criteria: {...criteria, hard_rules: hardRules}},
      },
    });
    return true;
  }
  queueProfileUpdate(db, id, {criteria: {...criteria, hard_rules: hardRules}});
  applyProfileInPlace(db, id);
  return true;
}
