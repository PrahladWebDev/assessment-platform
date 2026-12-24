const asyncHandler = require('express-async-handler');
const fs = require('fs/promises');
const path = require('path');
const { nanoid } = require('nanoid');
const Exam = require('../models/Exam');
const Question = require('../models/Question');
const Candidate = require('../models/Candidate');
const Submission = require('../models/Submission');
const Recording = require('../models/Recording');
const { UPLOAD_ROOT: RECORDING_ROOT } = require('../middleware/uploadRecording');
const { UPLOAD_ROOT: ANSWER_ROOT } = require('../middleware/uploadAnswer');
const { invalidateReportCache } = require('../services/reportCache');

// Only these can be set through the API — never createdBy, which decides who owns the exam.
const EDITABLE_FIELDS = [
  'title',
  'description',
  'questions',
  'durationMinutes',
  'startsAt',
  'endsAt',
  'negativeMarking',
  'proctoring',
  'status',
];

async function examFieldsFrom(body) {
  const fields = Object.fromEntries(EDITABLE_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  if (fields.questions) fields.totalMarks = await computeTotalMarks(fields.questions);
  return fields;
}

// POST /api/exams
const createExam = asyncHandler(async (req, res) => {
  const exam = await Exam.create({ ...(await examFieldsFrom(req.body)), createdBy: req.user._id });
  res.status(201).json(exam);
});

// GET /api/exams — own exams, or every exam for a superadmin
const listExams = asyncHandler(async (req, res) => {
  const filter = req.user.role === 'superadmin' ? {} : { createdBy: req.user._id };
  const exams = await Exam.find(filter).sort({ createdAt: -1 });
  res.json(exams);
});

// GET /api/exams/:id
const getExam = asyncHandler(async (req, res) => {
  const exam = await Exam.findById(req.params.id).populate('questions');
  if (!exam) {
    res.status(404);
    throw new Error('Exam not found.');
  }
  res.json(exam);
});

// PUT /api/exams/:id — `questions`, when sent, replaces the attached list
const updateExam = asyncHandler(async (req, res) => {
  const exam = await Exam.findByIdAndUpdate(req.params.id, await examFieldsFrom(req.body), {
    new: true,
    runValidators: true,
  });
  if (!exam) {
    res.status(404);
    throw new Error('Exam not found.');
  }
  res.json(exam);
});

// DELETE /api/exams/:id
// Removes the exam along with everything scoped to it: candidates, their
// submissions, and their recordings and uploaded answer files (both the Mongo
// documents and the files on disk). The question bank itself is left alone —
// questions are shared/reusable and only referenced by exam.questions, so
// deleting an exam should never delete a question.
const deleteExam = asyncHandler(async (req, res) => {
  const exam = await Exam.findById(req.params.id);
  if (!exam) {
    res.status(404);
    throw new Error('Exam not found.');
  }

  const examId = exam._id;

  // Files on disk won't be cleaned up by a Mongo cascade. Each candidate has their own
  // directory under both roots. Best-effort: a file that can't be removed shouldn't
  // block the rest of the deletion.
  const candidates = await Candidate.find({ exam: examId }).select('_id').lean();
  for (const { _id } of candidates) {
    for (const root of [RECORDING_ROOT, ANSWER_ROOT]) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await fs.rm(path.join(root, String(_id)), { recursive: true, force: true });
      } catch (err) {
        console.error(`[exam-delete] failed to remove files for candidate ${_id}:`, err.message);
      }
    }
  }

  await Promise.all([
    Recording.deleteMany({ exam: examId }),
    Submission.deleteMany({ exam: examId }),
    Candidate.deleteMany({ exam: examId }),
  ]);

  await exam.deleteOne();
  await invalidateReportCache(examId);

  res.status(204).send();
});

// POST /api/exams/:id/questions  { questionIds: [...] }
const attachQuestions = asyncHandler(async (req, res) => {
  const { questionIds } = req.body;
  if (!Array.isArray(questionIds)) {
    res.status(400);
    throw new Error('questionIds must be an array.');
  }
  const exam = await Exam.findById(req.params.id);
  if (!exam) {
    res.status(404);
    throw new Error('Exam not found.');
  }

  exam.questions = [...new Set([...exam.questions.map(String), ...questionIds])];
  exam.totalMarks = await computeTotalMarks(exam.questions);
  await exam.save();

  res.json(exam);
});

async function computeTotalMarks(questionIds) {
  const questions = await Question.find({ _id: { $in: questionIds } }).select('marks');
  return questions.reduce((sum, q) => sum + (q.marks || 0), 0);
}

// POST /api/exams/:id/candidates  { candidates: [{ name, email }, ...] }
// Generates one unguessable access token per candidate for the tokenized exam link.
const inviteCandidates = asyncHandler(async (req, res) => {
  const exam = await Exam.findById(req.params.id);
  if (!exam) {
    res.status(404);
    throw new Error('Exam not found.');
  }

  const { candidates } = req.body;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    res.status(400);
    throw new Error('candidates must be a non-empty array of { name, email }.');
  }

  if (!candidates.every((c) => typeof c?.name === 'string' && c.name.trim() && typeof c?.email === 'string' && c.email.trim())) {
    res.status(400);
    throw new Error('Every candidate needs a name and an email.');
  }

  const created = [];
  for (const c of candidates) {
    const accessToken = nanoid(32);
    // eslint-disable-next-line no-await-in-loop
    const candidate = await Candidate.findOneAndUpdate(
      { exam: exam._id, email: c.email.trim().toLowerCase() },
      { $setOnInsert: { name: c.name.trim(), accessToken } },
      { upsert: true, new: true }
    );
    created.push({
      id: candidate._id,
      name: candidate.name,
      email: candidate.email,
      examLink: `/exam/${candidate.accessToken}`,
    });
  }

  // Once links are out, the exam is no longer a draft.
  await Exam.updateOne({ _id: exam._id, status: 'draft' }, { $set: { status: 'active' } });

  res.status(201).json({ candidates: created });
});

// GET /api/exams/:id/candidates  - progress overview for the admin dashboard
const listCandidates = asyncHandler(async (req, res) => {
  const candidates = await Candidate.find({ exam: req.params.id }).select('-accessToken');
  res.json(candidates);
});

module.exports = {
  createExam,
  listExams,
  getExam,
  updateExam,
  deleteExam,
  attachQuestions,
  inviteCandidates,
  listCandidates,
};
