const Candidate = require('../models/Candidate');
const Exam = require('../models/Exam');
const Question = require('../models/Question');
const Submission = require('../models/Submission');
const env = require('../config/env');
const { scoreCodingAnswer } = require('./judgeService');
const { CompilerError } = require('./compilerService');
const { invalidateReportCache } = require('./reportCache');
const { emitCandidateUpdate } = require('../realtime/socket');

const OBJECTIVE_TYPES = ['mcq', 'multi_select', 'true_false'];
const FINISHED_STATUSES = ['submitted', 'auto_submitted'];

// A compiler outage must never turn into a silent zero, so coding answers that couldn't
// be judged stay pending and are retried by jobs/examSweep.js. After this many attempts
// (one per sweep) they are handed to a human in the manual-grading screen instead.
const MAX_GRADING_ATTEMPTS = 30;
// A timeout is usually the candidate's own slow code, but can also be a busy compiler
// box — so it only counts as a failed test case from this attempt on.
const TIMEOUT_FAILS_FROM_ATTEMPT = 3;

/** When this candidate's attempt ends: start + duration, capped by the exam window. */
function getDeadline(exam, candidate) {
  if (!candidate.startedAt) return null;
  const byDuration = new Date(candidate.startedAt).getTime() + exam.durationMinutes * 60 * 1000;
  const byWindow = exam.endsAt ? new Date(exam.endsAt).getTime() : Infinity;
  return new Date(Math.min(byDuration, byWindow));
}

/** Past the deadline plus the short grace period that lets a last autosave/submit land. */
function isTimeUp(exam, candidate, now = Date.now()) {
  const deadline = getDeadline(exam, candidate);
  return !!deadline && now > deadline.getTime() + env.submitGraceSeconds * 1000;
}

function hasContent(answer) {
  return !!(
    answer.selectedOptionIds?.length ||
    answer.textAnswer?.trim() ||
    answer.code?.trim() ||
    answer.fileUrl
  );
}

async function ensureSubmission(examId, candidateId) {
  try {
    await Submission.updateOne(
      { exam: examId, candidate: candidateId },
      { $setOnInsert: { answers: [], isFinal: false } },
      { upsert: true }
    );
  } catch (err) {
    if (err.code !== 11000) throw err; // lost a race to create it — it exists, which is all we need
  }
}

/**
 * Saves one answer atomically, so parallel autosaves for different questions can't
 * overwrite each other and nothing can be written once the submission is final.
 * Returns the updated submission, or null if the exam was already submitted.
 */
async function saveDraftAnswer({ exam, candidate, question, fields }) {
  await ensureSubmission(exam._id, candidate._id);
  const base = { exam: exam._id, candidate: candidate._id, isFinal: { $ne: true } };
  const $set = Object.fromEntries(Object.entries(fields).map(([k, v]) => [`answers.$.${k}`, v]));

  // Two passes: if a parallel request adds this question's first answer between our
  // update and our push, the second pass updates that new entry.
  for (let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const updated = await Submission.findOneAndUpdate(
      { ...base, 'answers.question': question._id },
      { $set },
      { new: true }
    );
    if (updated) return updated;
    // eslint-disable-next-line no-await-in-loop
    const pushed = await Submission.findOneAndUpdate(
      { ...base, 'answers.question': { $ne: question._id } },
      { $push: { answers: { question: question._id, type: question.type, ...fields } } },
      { new: true }
    );
    if (pushed) return pushed;
  }
  return null;
}

/**
 * Locks the submission and marks the candidate finished. Shared by the submit button,
 * violation auto-submit and the time-up sweep. Safe to call repeatedly or concurrently:
 * only the first caller finalizes. Grading then runs in the background, so the candidate
 * never waits on (or gets blocked by) the compiler service.
 */
async function finalizeSubmission({ exam, candidate, statusOnFinish }) {
  const deadline = getDeadline(exam, candidate);
  const submittedAt = new Date(Math.min(Date.now(), deadline ? deadline.getTime() : Infinity));

  await ensureSubmission(exam._id, candidate._id);
  const claimed = await Submission.findOneAndUpdate(
    { exam: exam._id, candidate: candidate._id, isFinal: { $ne: true } },
    { $set: { isFinal: true, submittedAt, gradingStatus: 'pending', gradingAttempts: 0 } },
    { new: true }
  );
  const finished = await Candidate.findOneAndUpdate(
    { _id: candidate._id, status: { $nin: FINISHED_STATUSES } },
    { $set: { status: statusOnFinish, submittedAt } },
    { new: true }
  );

  await invalidateReportCache(exam._id);
  if (finished) {
    emitCandidateUpdate(exam._id, 'submitted', { candidateId: candidate._id, status: finished.status });
  }
  if (claimed) {
    gradeSubmission(claimed._id).catch((err) =>
      console.error(`[grading] submission ${claimed._id} failed, will retry:`, err.message)
    );
  }
}

function normalizeText(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Ignores case and extra spaces. `|` separates alternatives, e.g. "colour|color". */
function gradeFillBlank(question, answer) {
  const expected = normalizeText(question.expectedAnswer);
  if (!expected) return { isCorrect: null, marksAwarded: 0 }; // no answer key — grade by hand
  const accepted = [expected, ...expected.split('|').map(normalizeText)].filter(Boolean);
  const isCorrect = accepted.includes(normalizeText(answer.textAnswer));
  return { isCorrect, marksAwarded: isCorrect ? question.marks : 0 };
}

function gradeObjective(question, answer, negativeMarking) {
  const correctIds = question.options.filter((o) => o.isCorrect).map((o) => String(o._id)).sort();
  const selectedIds = (answer.selectedOptionIds || []).map(String).sort();
  const isCorrect =
    correctIds.length === selectedIds.length && correctIds.every((id, i) => id === selectedIds[i]);

  let marksAwarded = isCorrect ? question.marks : 0;
  if (!isCorrect && negativeMarking && question.negativeMarks > 0) marksAwarded = -question.negativeMarks;
  return { isCorrect, marksAwarded };
}

/** Grades everything except coding answers, which need the compiler. */
function gradeWithoutCompiler(question, answer, exam) {
  if (!hasContent(answer)) return { isCorrect: false, marksAwarded: 0 };
  if (OBJECTIVE_TYPES.includes(question.type)) return gradeObjective(question, answer, exam.negativeMarking);
  if (question.type === 'fill_blank') return gradeFillBlank(question, answer);
  return { isCorrect: null, marksAwarded: 0 }; // subjective / file_upload: manual review
}

function sumMarks(answers) {
  return Math.round(answers.reduce((sum, a) => sum + (a.marksAwarded || 0), 0) * 100) / 100;
}

/**
 * Loads, changes and saves a submission, retrying if someone else saved in between
 * (e.g. an admin grading by hand while the background grader finishes).
 */
async function updateSubmission(filter, mutate) {
  for (let attempt = 1; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const submission = await Submission.findOne(filter);
    if (!submission) return null;
    mutate(submission);
    try {
      // eslint-disable-next-line no-await-in-loop
      await submission.save();
      return submission;
    } catch (err) {
      if (err.name !== 'VersionError' || attempt >= 5) throw err;
    }
  }
}

const gradingNow = new Set();

async function gradeSubmission(submissionId) {
  const key = String(submissionId);
  if (gradingNow.has(key)) return;
  gradingNow.add(key);
  try {
    const submission = await Submission.findById(submissionId);
    if (!submission || submission.gradingStatus !== 'pending') return;
    const exam = await Exam.findById(submission.exam);
    if (!exam) return;

    const questions = await Question.find({ _id: { $in: exam.questions } });
    const questionMap = new Map(questions.map((q) => [String(q._id), q]));
    const attempt = (submission.gradingAttempts || 0) + 1;

    const results = new Map();
    let compilerDown = false;
    for (const answer of submission.answers) {
      const question = questionMap.get(String(answer.question));
      if (!question || answer.gradedAt) continue;

      if (question.type !== 'coding' || !hasContent(answer)) {
        results.set(String(question._id), gradeWithoutCompiler(question, answer, exam));
      } else if (!compilerDown) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const result = await scoreCodingAnswer({
            language: answer.language,
            version: question.starterCode.find((s) => s.language === answer.language)?.version || 'latest',
            code: answer.code,
            question,
            timeoutFailsTestCase: attempt >= TIMEOUT_FAILS_FROM_ATTEMPT,
          });
          results.set(String(question._id), result);
        } catch (err) {
          if (!(err instanceof CompilerError)) throw err;
          console.warn(`[grading] submission ${key}: ${err.message} (attempt ${attempt})`);
          // Timeouts/unsupported languages concern this one answer; anything else means
          // the service itself is unavailable, so don't hammer it with the rest.
          compilerDown = !['TIMEOUT', 'UNSUPPORTED_LANGUAGE'].includes(err.code);
        }
      }
    }

    const graded = await updateSubmission({ _id: submissionId }, (doc) => {
      for (const answer of doc.answers) {
        const result = results.get(String(answer.question));
        if (result && !answer.gradedAt) {
          Object.assign(answer, result);
          // null = still needs a human, so it isn't "graded" yet
          if (result.isCorrect !== null) answer.gradedAt = new Date();
        }
      }
      const unjudged = doc.answers.some(
        (a) => a.type === 'coding' && !a.gradedAt && questionMap.has(String(a.question)) && !results.has(String(a.question))
      );
      doc.gradingAttempts = attempt;
      doc.gradingStatus = unjudged && attempt < MAX_GRADING_ATTEMPTS ? 'pending' : 'complete';
      doc.totalMarksAwarded = sumMarks(doc.answers);
      // Every question on the exam counts, including the ones the candidate skipped.
      doc.totalMarksPossible = questions.reduce((sum, q) => sum + (q.marks || 0), 0);
    });
    if (!graded) return;

    await invalidateReportCache(exam._id);
    emitCandidateUpdate(exam._id, 'graded', {
      candidateId: graded.candidate,
      gradingStatus: graded.gradingStatus,
      totalMarksAwarded: graded.totalMarksAwarded,
      totalMarksPossible: graded.totalMarksPossible,
    });
  } finally {
    gradingNow.delete(key);
  }
}

module.exports = {
  FINISHED_STATUSES,
  getDeadline,
  isTimeUp,
  hasContent,
  saveDraftAnswer,
  finalizeSubmission,
  gradeSubmission,
  gradeObjective,
  gradeFillBlank,
  updateSubmission,
  sumMarks,
};
