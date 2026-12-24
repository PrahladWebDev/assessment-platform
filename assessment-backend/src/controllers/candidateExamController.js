const asyncHandler = require('express-async-handler');
const fs = require('fs/promises');
const path = require('path');
const Question = require('../models/Question');
const Candidate = require('../models/Candidate');
const Submission = require('../models/Submission');
const { runAgainstTestCase, toCandidateSafeResults } = require('../services/judgeService');
const {
  FINISHED_STATUSES,
  getDeadline,
  hasContent,
  saveDraftAnswer,
  finalizeSubmission,
} = require('../services/submissionService');
const { UPLOAD_ROOT: ANSWER_ROOT } = require('../middleware/uploadAnswer');
const { emitCandidateUpdate } = require('../realtime/socket');
const { invalidateReportCache } = require('../services/reportCache');

// POST /api/exam/:token/verify-email
// Gate in front of the exam: candidate must type the email the invite was sent to
// before getExamForCandidate will hand over questions. This is NOT a security boundary
// — anyone with both the link and the correct email (which usually travel together in
// the same invite) sails through — it exists to catch the far more common case of the
// link being opened by the wrong person (forwarded mail, shared inbox, someone else's
// browser) before they ever see exam content or the candidate's status flips to
// "started". Doesn't persist anything; getExamForCandidate is still the source of truth
// for starting the attempt.
const verifyEmail = asyncHandler(async (req, res) => {
  const { candidate } = req;
  const submitted = String(req.body.email || '').trim().toLowerCase();

  if (!submitted) {
    res.status(400);
    throw new Error('Enter the email address the invite was sent to.');
  }

  if (submitted !== candidate.email) {
    res.status(403);
    throw new Error('That email does not match the invite for this exam link.');
  }

  res.json({ verified: true });
});

// GET /api/exam/:token
// Returns the exam with candidate-safe questions (no hidden test cases, no answer keys)
// plus everything already saved, so a refresh or a new browser resumes where they left off.
const getExamForCandidate = asyncHandler(async (req, res) => {
  const { exam } = req;

  // Conditional on startedAt so two tabs opening at once can't restart the clock.
  const justStarted = await Candidate.findOneAndUpdate(
    { _id: req.candidate._id, startedAt: null },
    { $set: { status: 'started', startedAt: new Date() } },
    { new: true }
  );
  const candidate = justStarted || (await Candidate.findById(req.candidate._id));
  if (justStarted) {
    emitCandidateUpdate(exam._id, 'status', { candidateId: candidate._id, status: candidate.status });
  }

  const [found, submission] = await Promise.all([
    Question.find({ _id: { $in: exam.questions } }),
    Submission.findOne({ exam: exam._id, candidate: candidate._id }),
  ]);
  // $in returns questions in arbitrary order; keep the order the admin chose.
  const byId = new Map(found.map((q) => [String(q._id), q]));
  const questions = exam.questions.map((id) => byId.get(String(id))).filter(Boolean);

  res.json({
    exam: {
      id: exam._id,
      title: exam.title,
      description: exam.description,
      durationMinutes: exam.durationMinutes,
      proctoring: exam.proctoring,
    },
    candidate: {
      id: candidate._id,
      name: candidate.name,
      status: candidate.status,
      startedAt: candidate.startedAt,
      violationCount: candidate.violationCount,
    },
    // The client counts down from these two, so a wrong clock on its machine doesn't matter.
    deadline: getDeadline(exam, candidate),
    serverTime: new Date(),
    questions: questions.map((q) => q.toCandidateSafeJSON()),
    answers: (submission?.answers || []).map((a) => ({
      questionId: a.question,
      selectedOptionIds: a.selectedOptionIds,
      textAnswer: a.textAnswer || '',
      code: a.code || '',
      language: a.language || '',
      fileUrl: a.fileUrl || '',
      originalName: a.originalName || '',
    })),
  });
});

// POST /api/exam/:token/run
// "Run Code" — executes against VISIBLE test cases only. Never scored, never persisted
// as part of the final grade. Lets candidates sanity-check their code before submitting.
const runCode = asyncHandler(async (req, res) => {
  const { exam } = req;
  const { questionId, code, language, version } = req.body;

  if (!exam.questions.map(String).includes(String(questionId))) {
    res.status(400);
    throw new Error('Question does not belong to this exam.');
  }

  const question = await Question.findById(questionId);
  if (!question || question.type !== 'coding') {
    res.status(400);
    throw new Error('Not a coding question.');
  }

  if (question.allowedLanguages?.length && !question.allowedLanguages.includes(language)) {
    res.status(400);
    throw new Error(`Language "${language}" is not allowed for this question.`);
  }

  const visibleCases = question.testCases.filter((tc) => !tc.isHidden);
  const results = [];
  for (const tc of visibleCases) {
    // eslint-disable-next-line no-await-in-loop
    const r = await runAgainstTestCase({
      language,
      version,
      code,
      testCase: tc,
      customCheckerCode: question.customCheckerCode || null,
    });
    results.push(r);
  }

  res.json({ results: toCandidateSafeResults(results) });
});

// Sent when an autosave/upload loses the race against submission.
function rejectFinished(res) {
  return res.status(403).json({ message: 'This exam has already been submitted.', code: 'EXAM_ENDED' });
}

// Shared by autosave and file upload once an answer has been stored.
async function afterAnswerSaved(exam, candidate, submission) {
  // Conditional, so a late autosave can never flip a submitted candidate back to in progress.
  await Candidate.updateOne({ _id: candidate._id, status: 'started' }, { $set: { status: 'in_progress' } });
  emitCandidateUpdate(exam._id, 'progress', {
    candidateId: candidate._id,
    status: 'in_progress',
    answeredCount: submission.answers.filter(hasContent).length,
    totalQuestions: exam.questions.length,
  });
  await invalidateReportCache(exam._id);
}

// POST /api/exam/:token/answers
// Autosave a single answer (any question type) without finalizing the submission.
const saveAnswer = asyncHandler(async (req, res) => {
  const { exam, candidate } = req;
  const { questionId, ...payload } = req.body;

  if (!exam.questions.map(String).includes(String(questionId))) {
    res.status(400);
    throw new Error('Question does not belong to this exam.');
  }

  const question = await Question.findById(questionId);
  if (!question) {
    res.status(404);
    throw new Error('Question not found.');
  }

  const submission = await saveDraftAnswer({ exam, candidate, question, fields: draftFields(question, payload) });
  if (!submission) return rejectFinished(res);

  await afterAnswerSaved(exam, candidate, submission);
  res.json({ saved: true });
});

function draftFields(question, payload) {
  const text = (v) => (typeof v === 'string' ? v : '');
  switch (question.type) {
    case 'mcq':
    case 'multi_select':
    case 'true_false': {
      const selected = Array.isArray(payload.selectedOptionIds) ? payload.selectedOptionIds.map(String) : [];
      return { selectedOptionIds: question.options.map((o) => o._id).filter((id) => selected.includes(String(id))) };
    }
    case 'fill_blank':
    case 'subjective':
      return { textAnswer: text(payload.textAnswer) };
    case 'coding': {
      const language = text(payload.language);
      if (language && question.allowedLanguages?.length && !question.allowedLanguages.includes(language)) {
        throw badRequest(`Language "${language}" is not allowed for this question.`);
      }
      return { code: text(payload.code), language };
    }
    default:
      // Never accept a fileUrl from the client: it could point at someone else's upload.
      throw badRequest('Files must be sent through the upload endpoint.');
  }
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// POST /api/exam/:token/upload  (multipart: file, questionId)
// The file is written to disk by the uploadAnswer multer middleware before this handler
// runs; here we record a reference to it on the (draft) submission. A rejected upload and
// a replaced file are both deleted, so a candidate holds at most one file per question.
const uploadAnswerFile = asyncHandler(async (req, res) => {
  const { exam, candidate } = req;
  const { questionId } = req.body;

  if (!req.file) throw badRequest('No file uploaded. Attach it as "file".');

  let stored = false;
  try {
    if (!exam.questions.map(String).includes(String(questionId))) {
      throw badRequest('Question does not belong to this exam.');
    }
    const question = await Question.findById(questionId);
    if (!question || question.type !== 'file_upload') throw badRequest('Not a file-upload question.');

    const before = await Submission.findOne({ exam: exam._id, candidate: candidate._id });
    const previousUrl = before?.answers.find((a) => String(a.question) === String(questionId))?.fileUrl;

    // Stored as a stable "candidateId/filename" reference rather than a public URL — the
    // actual bytes are only reachable through the authenticated admin download route.
    const fileUrl = `${candidate._id}/${req.file.filename}`;
    const { originalname: originalName } = req.file;
    const submission = await saveDraftAnswer({ exam, candidate, question, fields: { fileUrl, originalName } });
    if (!submission) return rejectFinished(res);
    stored = true;

    if (previousUrl && previousUrl !== fileUrl && previousUrl.startsWith(`${candidate._id}/`)) {
      const previousPath = path.join(ANSWER_ROOT, String(candidate._id), path.basename(previousUrl));
      await fs.rm(previousPath, { force: true });
    }

    await afterAnswerSaved(exam, candidate, submission);
    return res.json({ uploaded: true, fileUrl, originalName });
  } finally {
    if (!stored) await fs.rm(req.file.path, { force: true });
  }
});

// POST /api/exam/:token/submit
// Locks the exam immediately; grading continues in the background (submissionService.js).
const submitExam = asyncHandler(async (req, res) => {
  await finalizeSubmission({ exam: req.exam, candidate: req.candidate, statusOnFinish: 'submitted' });
  res.json({ submitted: true });
});

// POST /api/exam/:token/violations
// Logs a proctoring violation (fullscreen exit, tab switch, screen-share stopped, etc).
// If the exam's configured threshold is reached, auto-submits and grades immediately —
// the same finalizeSubmission() path the "Submit exam" button uses, so behavior is identical.
const logViolation = asyncHandler(async (req, res) => {
  const { exam, candidate } = req;
  const { type, meta } = req.body;

  const allowedTypes = [
    'fullscreen_exit',
    'tab_hidden',
    'screen_share_stopped',
    'webcam_denied',
    'copy_paste',
    'devtools',
  ];
  if (!allowedTypes.includes(type)) {
    res.status(400);
    throw new Error(`Invalid violation type. Must be one of: ${allowedTypes.join(', ')}`);
  }

  // Atomic, so violations reported at the same moment are all counted.
  const updated = await Candidate.findOneAndUpdate(
    { _id: candidate._id, status: { $nin: FINISHED_STATUSES } },
    { $push: { violations: { type, meta } }, $inc: { violationCount: 1 } },
    { new: true, runValidators: true }
  );
  if (!updated) return rejectFinished(res);
  const { violationCount } = updated;

  const threshold = exam.proctoring?.maxViolations ?? 3;
  const shouldAutoSubmit = threshold > 0 && violationCount >= threshold;

  emitCandidateUpdate(exam._id, 'violation', {
    candidateId: candidate._id,
    type,
    violationCount,
    threshold,
  });
  await invalidateReportCache(exam._id);

  if (shouldAutoSubmit) {
    await finalizeSubmission({ exam, candidate, statusOnFinish: 'auto_submitted' });
  }

  res.json({
    logged: true,
    violationCount,
    threshold,
    autoSubmitted: shouldAutoSubmit,
  });
});

// POST /api/exam/:token/recording-heartbeat  { webcamActive, screenActive }
// Candidate app calls this every ~10s while its MediaRecorder(s) are actually in the
// "recording" state (see useProctoring.js). This is the only signal that distinguishes
// "webcam is live right now" from "we received an uploaded segment a while ago" — the
// admin dashboard treats a heartbeat older than a short threshold as stalled/stopped.
const recordingHeartbeat = asyncHandler(async (req, res) => {
  const { exam, candidate } = req;
  const webcamActive = !!req.body.webcamActive;
  const screenActive = !!req.body.screenActive;

  const lastHeartbeatAt = new Date();
  // timestamps: false — updatedAt decides how long after submission recordings are still
  // accepted (candidateAuth.js), and heartbeats must not keep extending that.
  await Candidate.updateOne(
    { _id: candidate._id },
    { $set: { recording: { webcamActive, screenActive, lastHeartbeatAt } } },
    { timestamps: false }
  );

  emitCandidateUpdate(exam._id, 'recording', {
    candidateId: candidate._id,
    webcamActive,
    screenActive,
    lastHeartbeatAt: lastHeartbeatAt.toISOString(),
  });

  res.json({ ok: true });
});

module.exports = {
  verifyEmail,
  getExamForCandidate,
  runCode,
  saveAnswer,
  uploadAnswerFile,
  submitExam,
  logViolation,
  recordingHeartbeat,
};
