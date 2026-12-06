// Shared by persistence and the UI. Only an older scoring method needs a fresh
// assessment; profile revisions never invalidate a saved score.
export const SCORING_VERSION = 4;
export const eligibilityLabels = {
  verified: 'Required criteria met',
  unverified: 'Required criteria need verification',
  mismatch: 'A required criterion is not met',
};
export const assessmentEligibility = (assessment) =>
  assessment?.eligibility ?? assessment?.calculation?.eligibility ?? 'unverified';
export const oldScoringMethod = (assessment) =>
  (assessment?.scoringVersion ?? assessment?.calculation?.version ?? 0) < SCORING_VERSION;
// allowUnverified: the user chose to also act on records whose required
// criteria are not stated (held); a confirmed mismatch never qualifies.
export function automaticAssessmentError(
  assessment,
  threshold = null,
  {allowUnverified = false} = {},
) {
  if (!assessment) return null;
  if (oldScoringMethod(assessment))
    return 'Re-score with the current method before automatic actions';
  if (assessment.score === null) return 'The record must be scored before automatic actions';
  if (threshold !== null && assessment.score < threshold)
    return 'The score is below the minimum score for automatic applying';
  const eligibility = assessmentEligibility(assessment);
  return eligibility === 'verified' || (allowUnverified && eligibility === 'unverified')
    ? null
    : eligibilityLabels[eligibility];
}
