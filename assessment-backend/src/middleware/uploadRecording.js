const multer = require('multer');
const path = require('path');
const fs = require('fs');
const asyncHandler = require('express-async-handler');
const Recording = require('../models/Recording');

const UPLOAD_ROOT = path.join(__dirname, '..', 'uploads', 'recordings');

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const candidateId = String(req.candidate._id);
    const dir = path.join(UPLOAD_ROOT, candidateId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const type = (req.body.type || 'recording').replace(/[^a-z]/gi, '');
    const ext = (file.mimetype.split('/')[1] || 'webm').split(';')[0];
    cb(null, `${type}-${Date.now()}.${ext}`);
  },
});

// The candidate app uploads one segment per stream per minute, roughly 20MB each.
const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['video/webm', 'video/mp4', 'audio/webm', 'audio/ogg'];
    if (!allowed.includes(file.mimetype)) {
      return cb(Object.assign(new Error(`Unsupported recording mime type: ${file.mimetype}`), { status: 400 }));
    }
    cb(null, true);
  },
});

// Two streams (webcam + screen) at the browser's default bitrate come to about 40MB per
// minute; the allowance leaves room above that while still bounding what one exam link
// can write to the disk.
const MB = 1024 * 1024;
const recordingAllowance = (exam) => (500 + exam.durationMinutes * 60) * MB;

/** Runs before multer, so an over-quota upload is refused without touching the disk. */
const requireRecordingQuota = asyncHandler(async (req, res, next) => {
  const [usage] = await Recording.aggregate([
    { $match: { candidate: req.candidate._id } },
    { $group: { _id: null, bytes: { $sum: '$sizeBytes' } } },
  ]);
  if (usage && usage.bytes >= recordingAllowance(req.exam)) {
    res.status(413).json({ message: 'Recording storage limit reached for this exam.' });
    return;
  }
  next();
});

module.exports = { upload, requireRecordingQuota, UPLOAD_ROOT };
