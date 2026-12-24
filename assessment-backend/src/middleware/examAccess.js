const mongoose = require('mongoose');
const Exam = require('../models/Exam');

/** Admins manage the exams they created; a superadmin manages all of them. */
function canAccess(user, doc) {
  return user.role === 'superadmin' || String(doc.createdBy) === String(user._id);
}

async function findAccessibleExam(user, examId) {
  if (!mongoose.isValidObjectId(examId)) return null;
  const exam = await Exam.findById(examId);
  return exam && canAccess(user, exam) ? exam : null;
}

/**
 * For router.param(): blocks every route carrying an exam id the admin doesn't own. Says
 * 404 rather than 403 so it doesn't confirm that someone else's exam exists.
 */
async function requireExamAccess(req, res, next, examId) {
  try {
    if (await findAccessibleExam(req.user, examId)) return next();
    return res.status(404).json({ message: 'Exam not found.' });
  } catch (err) {
    return next(err);
  }
}

module.exports = { canAccess, findAccessibleExam, requireExamAccess };
