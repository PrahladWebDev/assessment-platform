const asyncHandler = require('express-async-handler');
const Candidate = require('../models/Candidate');
const { FINISHED_STATUSES, isTimeUp, finalizeSubmission } = require('../services/submissionService');

// The final recording segments are uploaded just after submission; this is how long
// that stays possible.
const RECORDING_UPLOAD_WINDOW_MS = 10 * 60 * 1000;

/**
 * Candidates never log in with a username/password. Their access token (from the
 * one-time exam link, e.g. /exam/:token) is the credential. Attaches req.candidate and
 * req.exam, or sends the error response and returns false.
 */
async function resolveCandidate(req, res) {
  const candidate = await Candidate.findOne({ accessToken: String(req.params.token) }).populate('exam');
  if (!candidate) {
    res.status(404).json({ message: 'Invalid exam link.' });
    return false;
  }
  if (!candidate.exam) {
    res.status(404).json({ message: 'Exam no longer exists.' });
    return false;
  }
  req.candidate = candidate;
  req.exam = candidate.exam;
  return true;
}

// `code: EXAM_ENDED` tells the candidate app that the attempt is over, as opposed to a
// request that failed and is worth retrying.
const ended = (res, message) => res.status(403).json({ message, code: 'EXAM_ENDED' });

/** Resolves the token and enforces the exam window and the candidate's own time limit. */
const requireCandidateToken = asyncHandler(async (req, res, next) => {
  if (!(await resolveCandidate(req, res))) return;
  const { candidate, exam } = req;
  const now = new Date();

  if (FINISHED_STATUSES.includes(candidate.status)) {
    ended(res, 'This exam has already been submitted.');
    return;
  }

  if (candidate.startedAt) {
    if (isTimeUp(exam, candidate)) {
      await finalizeSubmission({ exam, candidate, statusOnFinish: 'auto_submitted' });
      ended(res, 'Time is up. This exam has already been submitted.');
      return;
    }
    next();
    return;
  }

  // Not started yet. Closing an exam only stops new attempts; candidates already inside
  // keep the time they were given.
  if (exam.startsAt && now < exam.startsAt) {
    res.status(403).json({ message: 'This exam has not started yet.' });
    return;
  }
  if (exam.endsAt && now > exam.endsAt) {
    await Candidate.updateOne({ _id: candidate._id, status: 'invited' }, { $set: { status: 'expired' } });
    ended(res, 'This exam window has closed.');
    return;
  }
  if (exam.status === 'closed') {
    ended(res, 'This exam is closed.');
    return;
  }
  next();
});

/**
 * For the proctoring routes (recording upload + heartbeat), which must still work in the
 * moments right after submission so the last recording segment isn't lost — but not
 * before the exam is started, or indefinitely after it ended.
 */
const requireCandidateTokenForProctoring = asyncHandler(async (req, res, next) => {
  if (!(await resolveCandidate(req, res))) return;
  const { candidate, exam } = req;

  if (!exam.proctoring?.webcam && !exam.proctoring?.screenShare) {
    res.status(403).json({ message: 'This exam is not recorded.' });
    return;
  }
  const finished = FINISHED_STATUSES.includes(candidate.status);
  // updatedAt, not submittedAt: a time-up submission is dated to the deadline, which may
  // be earlier than the moment it was actually closed.
  const tooLate = finished
    ? Date.now() - new Date(candidate.updatedAt).getTime() > RECORDING_UPLOAD_WINDOW_MS
    : isTimeUp(exam, candidate, Date.now() - RECORDING_UPLOAD_WINDOW_MS);
  if (!candidate.startedAt || tooLate) {
    ended(res, 'Recordings are no longer accepted for this exam.');
    return;
  }
  next();
});

module.exports = { requireCandidateToken, requireCandidateTokenForProctoring };
