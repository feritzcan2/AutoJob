// @ts-check
import {isConversation} from '../../workspaces/conversation.mjs';
import {
  normalizeFields,
  validateAnswers,
  OUTCOME_FIELD,
  SIMILAR_KEY,
  similarDecision,
} from '../question-forms.mjs';
import {randomUUID} from 'node:crypto';
import {boundedText} from '../../templates/catalog.mjs';
import {json} from './rows.mjs';
// AutomationStore methods: questions to the user and how answers resume tasks.
export const questionMethods = {
  questionScope(id, question) {
    if (question.recordId || Object.hasOwn(question, 'sourceUrl')) return question;
    // Recover the scope of older questions from their durable task, never from
    // the currently assigned worker or a guessed URL host.
    const task = question.taskId
      ? json(
          this.db
            .prepare('SELECT data FROM workspace_tasks WHERE workspace_id=? AND id=?')
            .get(id, question.taskId),
        )
      : null;
    return {...question, sourceUrl: task && !task.recordId ? (task.sourceUrl ?? null) : null};
  },
  askQuestion(
    id,
    {
      text,
      recordId = null,
      fields = null,
      accessCheck = null,
      outcome = false,
      verification = false,
      code = false,
      coverLetter = null,
    },
    {runId = undefined} = {},
  ) {
    text = boundedText(text, 'Question', 6000);
    fields = normalizeFields(fields);
    if (recordId && this.result(id, recordId).status === 'dismissed')
      throw Error('Cannot ask a question about a rejected record');
    const run = runId ? this.activeRun(id, runId) : null,
      sourceUrl =
        !recordId && ['run', 'trial'].includes(run?.kind) ? (run.sourceUrl ?? null) : null;
    const a = this.get(id),
      previous = (a.questions ?? []).find(
        (q) =>
          Boolean(q.conversation) === isConversation(run) &&
          q.answer == null &&
          q.text === text &&
          q.recordId === recordId &&
          (q.sourceUrl ?? null) === sourceUrl &&
          JSON.stringify(q.fields ?? null) === JSON.stringify(fields),
      );
    if (previous) return previous;
    const question = {
      id: randomUUID(),
      text,
      recordId,
      sourceUrl,
      fields,
      ...(isConversation(run) ? {conversation: true} : {}),
      ...(accessCheck ? {accessCheck} : {}),
      ...(outcome ? {outcome: true} : {}),
      ...(verification ? {verification: true} : {}),
      ...(code ? {code: true} : {}),
      // Answered only by approving the letter on the Files page (cover-letters.mjs).
      ...(coverLetter ? {coverLetter} : {}),
      answer: null,
      createdAt: this.now(),
      ...(run ? {runId: run.id} : {}),
      ...(run?.taskId ? {taskId: run.taskId} : {}),
      ...(run?.resumeContext
        ? {
            browserContext: {
              ...run.resumeContext,
              runId: run.id,
              workerId: run.workerId,
              sourceUrl: run.sourceUrl,
            },
          }
        : {}),
    };
    this.store.workspaces.tasks.atomic(() => {
      this.put({...a, questions: [...(a.questions ?? []), question]});
      this.event(id, 'question_asked', {id: question.id});
    });
    this.questionAsked?.(id, question);
    return question;
  },
  // Adds fields to an open question: a record task asks again a field the
  // document check returned, and the user still answers one form.
  extendQuestion(id, questionId, fields) {
    const a = this.get(id),
      question = (a.questions ?? []).find((q) => q.id === questionId);
    if (!question || question.answer != null) throw Error('The question is no longer open');
    const added = normalizeFields(fields).filter(
      (f) => !question.fields.some((current) => current.id === f.id),
    );
    if (!added.length) return question;
    const updated = {...question, fields: normalizeFields([...question.fields, ...added])};
    this.store.workspaces.tasks.atomic(() => {
      this.put({...a, questions: a.questions.map((q) => (q.id === questionId ? updated : q))});
      this.event(id, 'question_asked', {id: questionId});
    });
    return updated;
  },
  answerQuestion(id, questionId, value) {
    const a = this.get(id),
      question = (a.questions ?? []).find((q) => q.id === questionId);
    if (!question) throw Error('The question does not belong to this workspace');
    if (question.answer !== null) throw Error('This question was already answered');
    // Decisions the user applies to similar listings travel next to the values.
    let similar = [];
    if (value && typeof value === 'object' && !Array.isArray(value) && SIMILAR_KEY in value) {
      ({[SIMILAR_KEY]: similar, ...value} = value);
      similar = Array.isArray(similar) ? similar : [];
    }
    // An instruction replaces the answer: the user tells the agent what to do
    // instead of supplying the asked facts.
    const instruction =
      value && typeof value === 'object' && !Array.isArray(value) && 'instruction' in value
        ? boundedText(value.instruction, 'Instruction', 10000)
        : null;
    const result = instruction
        ? {summary: instruction, values: null}
        : question.fields && typeof value !== 'string'
          ? validateAnswers(question.fields, value)
          : {summary: boundedText(value, 'Answer', 10000), values: null},
      answer = result.summary;
    // Documents attached while the question was open belong to this answer.
    const documents = this.messages(id)
      .filter((m) => m.document && m.at >= question.createdAt)
      .map((m) => m.document);
    const updated = {
      ...question,
      answer,
      answerValues: result.values,
      ...(instruction ? {instruction: true} : {}),
      ...(documents.length ? {documents} : {}),
      answeredAt: this.now(),
    };
    const standing = (question.fields ?? [])
      .filter((f) => similar.includes(f.id) && similarDecision(f) && result.values?.[f.id] != null)
      .map((f) => f.id);
    if (question.recordId && standing.length) updated.standing = standing;
    const runId = question.runId ?? question.browserContext?.runId,
      origin = runId
        ? json(
            this.db
              .prepare('SELECT data FROM automation_runs WHERE automation_id=? AND id=?')
              .get(id, runId),
          )
        : null;
    const conversation =
      !question.recordId &&
      !question.sourceUrl &&
      !question.browserContext?.sourceUrl &&
      (question.conversation === true || origin?.kind === 'interview');
    // Earlier versions asked the user for an uncertain outcome. An answer to
    // such a question still resolves the record: submitted completes it, not
    // submitted makes it sendable again.
    let resolved = null;
    if (question.outcome && question.recordId) {
      const item = this.result(id, question.recordId),
        // Compare by position in the question's own options: questions stored
        // by earlier versions carry Turkish option labels.
        options =
          question.fields?.find((f) => f.id === OUTCOME_FIELD.id)?.options ?? OUTCOME_FIELD.options,
        choice = options.indexOf(result.values?.[OUTCOME_FIELD.id]),
        at = this.now();
      if (item.status === 'uncertain' && choice === 0)
        resolved = {
          ...item,
          status: 'completed',
          evidence: 'The user confirmed the record was submitted.',
          verifiedAt: at,
          updatedAt: at,
        };
      if (item.status === 'uncertain' && choice === 1)
        resolved = {
          ...item,
          status: item.proposal ? 'prepared' : 'found',
          approvedDigest: null,
          requiresReview: true,
          evidence: 'The user reported the record was not submitted; it can be sent again.',
          verifiedAt: at,
          updatedAt: at,
        };
    }
    this.store.workspaces.tasks.atomic(() => {
      this.put({...a, questions: a.questions.map((q) => (q.id === questionId ? updated : q))});
      if (resolved) this.putResult(resolved);
      this.message(
        id,
        'user',
        question.text + (instruction ? '\nInstruction: ' : '\nAnswer: ') + answer,
        {
          questionId,
          conversation,
          ...(runId ? {runId} : {}),
        },
      );
      this.event(id, 'question_answered', {id: questionId});
    });
    return updated;
  },
  questionContext(id, question) {
    if (question.answer == null && question.recordId)
      question = {
        ...question,
        canDismissRecord: ['found', 'prepared', 'uncertain'].includes(
          this.result(id, question.recordId).status,
        ),
      };
    if (question.answer != null || question.browserContext) return question;
    // Older questions predate saved tab context. Match their owning run even
    // after it leaves the short recent-history list; never guess across workers.
    const matches = this.db
      .prepare(
        `SELECT data FROM automation_runs WHERE automation_id=?
   AND json_extract(data,'$.recordId') IS ? AND json_extract(data,'$.startedAt')<=?
   AND (json_extract(data,'$.finishedAt') IS NULL OR json_extract(data,'$.finishedAt')>=?) LIMIT 2`,
      )
      .all(id, question.recordId ?? null, question.createdAt, question.createdAt)
      .map(json);
    if (matches.length !== 1 || !matches[0].resumeContext) return question;
    const run = matches[0];
    return {
      ...question,
      browserContext: {
        ...run.resumeContext,
        runId: run.id,
        workerId: run.workerId,
        sourceUrl: run.sourceUrl,
      },
    };
  },
};
