// @ts-check
import {randomUUID} from 'node:crypto';
import {APPLICANT_SYSTEMS, registrableDomain} from '../templates/job-search/applicant-systems.mjs';
import {createFailureReporter, host, scrubText} from './scan-failure-report.mjs';

// Reports applications (execute tasks) that end failed, blocked or timed out
// for a reason the app might fix: a technical or site problem, or a stop the
// app ended without a reason. Stops that need the user (an answer, a login, a
// CAPTCHA) or that exclude them are only counted in the daily usage report.
// Codes leave the machine, plus the short reason the agent gave for a technical
// or site problem; never the profile, form answers, CV or listing text.
const REPORTED_STATUSES = new Set(['failed', 'blocked', 'timeout']);
const USER_SIDE = new Set([
  'needs_answer',
  'needs_login',
  'needs_code',
  'needs_payment',
  'verification',
  'listing_closed',
  'email_only',
  'not_eligible',
]);

/** An application that just ended in a status worth a report. */
export function reportableApplicationFailure(run, previousStatus) {
  return Boolean(
    run &&
    run.recordOperation === 'execute' &&
    REPORTED_STATUSES.has(run.status) &&
    previousStatus !== run.status &&
    !USER_SIDE.has(run.blocker?.category),
  );
}

// The registrable part of a URL's host: jobs.example.co.uk -> example.co.uk.
function domain(value) {
  const name = host(value);
  return name === 'unknown' ? null : registrableDomain(name);
}

// Where the run ended: the listing site, a known applicant system or an
// employer's own site.
function formSite(run) {
  const last = run.navigation?.at(-1)?.url ?? run.observations?.at(-1)?.url,
    form = last ? domain(last) : null;
  if (!form) return 'none';
  if ([run.sourceUrl, ...(run.sources ?? [])].some((url) => url && domain(url) === form))
    return 'listing_site';
  return APPLICANT_SYSTEMS.has(form) ? form : 'employer_site';
}

function formStep(run) {
  if (run.submission) return `submitted_${run.submission.outcome ?? 'unknown'}`;
  return run.browserSteps ? 'before_submit' : 'not_opened';
}

export function applicationFailureEvent(run, {release, environment, installId = null}) {
  const category = run.blocker?.category ?? 'none',
    site = host(run.sourceUrl ?? run.sources?.[0]),
    form = formSite(run),
    // Only the app's own codes: the summary holds the employer and the user's facts.
    code = run.toolFailure?.tool
      ? `tool:${run.toolFailure.tool}`
      : (String(run.stop?.evidence ?? '').match(/\b[a-z]+(?:_[a-z]+)+\b/)?.[0] ?? 'none');
  return {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: (run.finishedAt ?? Date.now()) / 1000,
    platform: 'node',
    level: run.status === 'failed' ? 'error' : 'warning',
    logger: 'jobloop.application',
    release,
    environment,
    // The anonymous install ID, so Sentry counts affected users.
    ...(installId ? {user: {id: installId}} : {}),
    message: {formatted: `application ${run.status} (${category}) ${form}: ${code}`},
    fingerprint: ['jobloop-application', run.status, category, form, code],
    tags: {
      site,
      form_site: form,
      status: run.status,
      category,
      step: formStep(run),
      code,
      model: run.conversation?.settings?.model ?? 'unknown',
      provider: run.conversation?.provider ?? 'unknown',
      recovered_after_crash: String(Boolean(run.recoveredAfterCrash)),
      ...(installId ? {install_id: installId} : {}),
    },
    extra: {
      reason: scrubText(run.blocker?.reason, 200),
      // The agent's own reason when the app showed a generic one instead (an
      // unconfirmed send): the cause the generic sentence hides.
      agentReason: scrubText(run.blocker?.agentReason, 200) || null,
      // Without a blocker the app ended the run, so the summary is the app's text.
      summary: run.blocker ? '' : scrubText(run.summary, 200),
      toolFailure: run.toolFailure
        ? {
            tool: run.toolFailure.tool,
            message: scrubText(run.toolFailure.message, 200),
            count: run.toolFailure.count,
          }
        : null,
      durationMs: run.finishedAt && run.startedAt ? run.finishedAt - run.startedAt : null,
      browserSteps: run.browserSteps ?? 0,
      agentTokens: run.tokenUsage?.agentTokens ?? null,
    },
  };
}

export const createApplicationFailureReporter = (options) =>
  createFailureReporter({...options, buildEvent: applicationFailureEvent});
