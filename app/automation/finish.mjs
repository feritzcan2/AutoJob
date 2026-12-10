// @ts-check
import {taskHasRecord} from '../records/task-scope.mjs';
import {
  validateWorkCompletion,
  hasUnblockedScanWork,
  scanWorkVerified,
} from '../sources/scan-work.mjs';
import {scanCheckpoint} from '../sources/automation-scan.mjs';
import {sourceScan} from '../sources/scan-issues.mjs';
import {validateLoginQuestion, LOGGED_IN_FIELD} from './login-question.mjs';
import {CAPTCHA_SOLVED_FIELD} from './question-forms.mjs';
import {sourceStop} from './stop.mjs';
import {holdForTechnicalRetry} from './recovery.mjs';
import {searchLearning, searchLearningSummary} from '../sources/search-learning.mjs';
import {recipeNeedsTerms} from '../sources/recipe.mjs';
import {recordBlocker, BLOCKER_REASON_MAX} from '../records/blockers.mjs';
import {submissionUnsent} from '../records/submission.mjs';

// Why an execute whose send is unconfirmed stopped. A step only the user can
// take on the open tab (a code sent by email, a sign-in, an answer, a payment)
// stays as the agent reported it, and an error the site showed after the
// click is quoted, and so is the site's request to confirm the application
// with a code or link it sent. Anything else, a CAPTCHA after the click included, gets the
// generic sentence: the send itself is what the user has to check.
const clip = (text, room) => (text.length > room ? text.slice(0, room - 1) + '…' : text);
const USER_STEPS = ['needs_code', 'needs_login', 'needs_answer', 'needs_payment'];
export function uncertainSubmissionBlocker(blocker, submission) {
  if (USER_STEPS.includes(blocker?.category)) return blocker;
  const quote = String(submission?.quote ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (submission?.outcome === 'verify')
    return {
      category: 'needs_code',
      reason: quote
        ? `The site asks to confirm the application: "${clip(quote, BLOCKER_REASON_MAX - 45)}"`
        : 'The site asks to confirm the application with a code or link it sent.',
      userAction: 'Confirm it from your email, then check it arrived',
    };
  if (submission?.outcome === 'error' && quote) {
    const prefix = 'The site showed an error after the submit click: ',
      room = BLOCKER_REASON_MAX - prefix.length - 2;
    return {
      category: 'site_problem',
      reason: `${prefix}"${clip(quote, room)}"`,
      userAction: 'Check whether it arrived, then send again or mark it',
    };
  }
  return {
    category: 'technical',
    reason: 'The submission result could not be confirmed.',
    userAction: 'Send it again or mark it yourself',
  };
}

// finish_automation_run: check that the reported status is backed by the saved
// task state, ask the user what only they can answer, then report the run.
export function finishAutomationRun({
  db,
  id,
  run,
  active,
  automation,
  args,
  collecting,
  snapshot,
  verification = null,
  report,
}) {
  const status = args.status;
  // Checked first: a refused finish must not leave questions or stops behind.
  let blocker = active.recordOperation ? recordBlocker(status, args.blocker) : null;
  const reported = blocker;
  // The user is asked to solve a CAPTCHA only while the page shows one.
  if (blocker?.category === 'verification' && verification?.state === 'cleared')
    throw Error(
      'The latest page reading shows the verification check as passed. Do not ask the user to solve it: observe the tab again and continue the form. If a step still fails, report that step as the blocker.',
    );
  if (collecting && status === 'completed' && !active.scan?.complete)
    throw Error(
      'CLI pages and the Jev/agent review are not finished; continue with collect_source_page.',
    );
  if (
    sourceScan(active) &&
    args.stop?.kind === 'access' &&
    ['blocked', 'failed'].includes(status)
  ) {
    const sites = new Set(
      db.jevTasks.list(id, active.taskId ?? run.id).flatMap((t) =>
        t.items
          .filter((i) => i.error === 'access_barrier')
          .map((i) => i.blockedSite)
          .filter(Boolean),
      ),
    );
    if (active.siteWait) sites.add(active.siteWait.site);
    if (sites.size && hasUnblockedScanWork(active, sites))
      throw Object.assign(
        Error(
          'The access blocker applies only to the reported sites. Other sites have pending listings or searches; process them and leave the blocked addresses in the pending queue.',
        ),
        {code: 'JEV_WORK_REMAINS'},
      );
  }
  // The collector reported a search value it cannot write: the next round
  // learns it in a trial, so the run ends without a technical retry.
  if (collecting && active.searchLearning && status !== 'completed')
    return report(id, run.id, 'interrupted', searchLearningSummary(active.searchLearning), false);
  // A learning trial ends only with the recipe learned for the value.
  const learning = active.kind === 'trial' ? searchLearning(automation, active.sourceUrl) : null;
  if (learning && status === 'completed')
    throw Error(
      `This trial learns how the site writes the ${learning.field} "${learning.value}". Save the recipe with save_source_recipe first (see assignedSource.searchLearning), or report the trial blocked with what you observed.`,
    );
  // A trial of a search without terms ends only with the terms chosen.
  if (
    active.kind === 'trial' &&
    status === 'completed' &&
    recipeNeedsTerms(automation.sourceSettings?.[active.sourceUrl]?.recipe)
  )
    throw Error(
      'This source has no search terms yet. Choose up to 10 from the profile’s target roles, in the form siteSearch.notes describes when present, and save them with save_source_recipe terms before you complete the trial.',
    );
  const stop =
    collecting && active.collectorError && ['failed', 'blocked'].includes(status)
      ? {kind: 'technical', evidence: active.collectorError, issueIds: []}
      : sourceStop(active, args);
  // A login form on the last observed page is an app-verified barrier: the
  // app asks the user itself instead of judging the agent's summary text.
  let loginAsked = false;
  if (
    ['blocked', 'failed'].includes(status) &&
    active.kind !== 'interview' &&
    snapshot &&
    !(automation.questions ?? []).some(
      (q) =>
        q.answer == null &&
        q.accessCheck?.kind === 'login' &&
        (active.recordId
          ? taskHasRecord(active, q.recordId)
          : !q.recordId && q.sourceUrl === active.sourceUrl),
    )
  ) {
    let accessCheck = null;
    try {
      accessCheck = validateLoginQuestion(snapshot, {
        kind: 'login',
        snapshotId: snapshot.id,
        evidence: stop?.evidence,
      });
    } catch {}
    if (accessCheck) {
      db.askQuestion(
        id,
        {
          text: args.summary,
          accessCheck: {...accessCheck, checkedAt: db.now()},
          fields: [LOGGED_IN_FIELD],
          ...(active.recordId ? {recordId: active.recordId} : {}),
        },
        {runId: run.id},
      );
      loginAsked = true;
    }
  }
  // An execute that ends without portal proof leaves the record uncertain.
  // The app does not ask the user for the outcome: it reports a technical
  // error and the record can be sent again.
  if (
    ['blocked', 'failed'].includes(status) &&
    active.recordOperation === 'execute' &&
    active.recordId &&
    !loginAsked
  ) {
    const item = db.result(id, active.recordId),
      // A reservation that sent nothing is released when the run ends; the
      // agent's own blocker stands.
      unsent =
        item.status === 'executing' && active.actionId === item.id && submissionUnsent(active),
      // An earlier uncertain send that this run never tried again keeps the
      // reason this run stopped for.
      attempted = item.attemptRunId === active.id;
    if (
      !unsent &&
      attempted &&
      (item.status === 'uncertain' || (item.status === 'executing' && active.actionId === item.id))
    )
      blocker = uncertainSubmissionBlocker(blocker, active.submission);
  }
  // A CAPTCHA before anything was sent: the user solves it on the open tab and
  // the answer resumes the task there. The page's own verification state
  // counts too, because a checkbox that will not take a click is often
  // reported as a technical error.
  if (
    ['blocked', 'failed'].includes(status) &&
    ['execute', 'prepare'].includes(active.recordOperation) &&
    active.recordId &&
    !loginAsked &&
    (blocker?.category === 'verification' ||
      (verification?.state === 'required' &&
        (!blocker || ['technical', 'site_problem'].includes(blocker.category))))
  ) {
    const item = db.result(id, active.recordId);
    if (
      ['found', 'prepared'].includes(item.status) &&
      !(db.get(id).questions ?? []).some((q) => q.recordId === item.id && q.answer == null)
    ) {
      db.askQuestion(
        id,
        {
          text: `${item.title ?? item.url}: a CAPTCHA stops the ${active.recordOperation === 'execute' ? 'application' : 'preparation'}. Solve it in the open tab in Chrome, then answer Yes; the agent continues from that tab.\nAgent note: ${String(args.summary ?? '').slice(0, 1500)}`,
          recordId: item.id,
          fields: [CAPTCHA_SOLVED_FIELD],
          verification: true,
        },
        {runId: run.id},
      );
      blocker = {
        category: 'verification',
        reason:
          blocker?.category === 'verification'
            ? blocker.reason
            : 'A CAPTCHA on the page needs to be solved.',
        userAction: 'Solve the CAPTCHA on the open tab, then answer Yes',
      };
    }
  }
  if (
    status === 'completed' &&
    active.siteWait &&
    db.siteAccess.forWait(active.siteWait).status('https://' + active.siteWait.site)
  )
    throw Error('A shared wait for this site is in progress; report this round as blocked.');
  if (active.kind === 'trial' && !active.browserSteps)
    throw Error(
      'This trial has not checked the source yet. First check current access with browser_open. The previous trial’s blocker report is not evidence for this round.',
    );
  if (status === 'completed' && active.kind === 'run' && active.sourceUrl && !active.recordId) {
    if (Object.keys(active.scanIssues ?? {}).length)
      throw Error(
        'There are unresolved page issues. Reopen these addresses with browser_open; if they do not load, report failed and the app retries later.',
      );
    // The verified searches decide; agents that saw pages beyond the page
    // budget reported complete:false and were refused in a loop.
    const scan = scanWorkVerified(active)
      ? {...active.scan, complete: true, pendingUrls: []}
      : scanCheckpoint(active, args.scan);
    if (!scan.complete && args.goalReached)
      throw Error('An incomplete scan cannot report the goal as reached');
    if (!scan.complete)
      throw Error(
        'The source scan is not finished. There is no time or step limit; keep processing the remaining pages in the same task and close it with complete_scan_search. Report a real access blocker as blocked.',
      );
    scan.completion = validateWorkCompletion(active, scan);
    if (scan.completion === 'cutoff' && args.goalReached)
      throw Error(
        'Reaching the date cutoff of a new-listing check does not mean the automation goal is finished.',
      );
    db.putRun({...active, scan});
  }
  if (stop?.kind === 'technical') {
    const retry = holdForTechnicalRetry(db, id, run.id, {
      stop,
      urls: Object.values(db.run(run.id).scanIssues ?? {})
        .filter((i) => stop.issueIds.includes(i.id))
        .map((i) => i.url),
      summary: args.summary,
    });
    if (retry) return report(id, run.id, retry.status, retry.summary, false);
  } else if (stop) db.putRun({...db.run(run.id), stop});
  if (active.recordOperation && run.taskId) {
    const queue = db.store.workspaces.tasks,
      task = queue.get(id, run.taskId);
    if (task && (blocker || task.blocker)) queue.put({...task, blocker});
  }
  // Kept on the run as well, for the application failure report, with the
  // agent's own reason when the app replaced it with a generic one: the card
  // shows the app's sentence, the report the cause.
  if (blocker)
    db.putRun({
      ...db.run(run.id),
      blocker:
        reported && reported.reason !== blocker.reason
          ? {...blocker, agentReason: reported.reason}
          : blocker,
    });
  return report(id, run.id, status, args.summary, args.goalReached === true);
}
