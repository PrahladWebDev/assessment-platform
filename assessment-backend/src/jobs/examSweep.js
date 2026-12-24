const Candidate = require('../models/Candidate');
const Submission = require('../models/Submission');
const { isTimeUp, finalizeSubmission, gradeSubmission } = require('../services/submissionService');

const INTERVAL_MS = 60 * 1000;

/**
 * Submits attempts whose time has run out even if the candidate's browser never did
 * (closed tab, lost connection), then retries any grading that is still pending
 * (compiler was down, or the server restarted mid-grading).
 */
async function sweepExams() {
  // 'expired' + startedAt: attempts that were cut off by the exam window closing before
  // this job existed. Their saved answers were never graded, so pick them up too.
  const open = await Candidate.find({
    status: { $in: ['started', 'in_progress', 'expired'] },
    startedAt: { $ne: null },
  }).populate('exam');

  for (const candidate of open) {
    if (!candidate.exam || !isTimeUp(candidate.exam, candidate)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await finalizeSubmission({ exam: candidate.exam, candidate, statusOnFinish: 'auto_submitted' });
    } catch (err) {
      console.error(`[exam-sweep] could not submit candidate ${candidate._id}:`, err.message);
    }
  }

  const pending = await Submission.find({ isFinal: true, gradingStatus: 'pending' }).select('_id').lean();
  for (const { _id } of pending) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await gradeSubmission(_id);
    } catch (err) {
      console.error(`[exam-sweep] could not grade submission ${_id}:`, err.message);
    }
  }
}

let running = false;
async function tick() {
  if (running) return; // a slow sweep must not overlap the next one
  running = true;
  try {
    await sweepExams();
  } catch (err) {
    console.error('[exam-sweep] sweep failed:', err.message);
  } finally {
    running = false;
  }
}

let intervalId = null;
function startExamSweepJob() {
  if (intervalId) return;
  intervalId = setInterval(tick, INTERVAL_MS);
  tick();
}

module.exports = { startExamSweepJob, sweepExams };
