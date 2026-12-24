// Tests run the real Express app over HTTP against a real MongoDB, with a stub in place
// of the compiler service. Point TEST_MONGO_URI somewhere else if 127.0.0.1 isn't right;
// the database is dropped before every run.
const http = require('http');

const compiler = { mode: 'ok' }; // 'ok' | 'down' | 'slow'
const compilerServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (compiler.mode === 'down') return res.writeHead(503).end('{}');
    if (compiler.mode === 'slow' && req.url === '/execute') return undefined; // never answers
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/runtimes') {
      return res.end(JSON.stringify([{ language: 'python', version: '3.12.0', aliases: [] }]));
    }
    // "Runs" the code by printing it, so a test controls the output through the source.
    const { files } = JSON.parse(body);
    return res.end(JSON.stringify({ run: { stdout: files[0].content, stderr: '', code: 0 } }));
  });
});

let server;
let baseUrl;

async function start() {
  await new Promise((r) => compilerServer.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGO_URI: process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/assessment_platform_test',
    JWT_SECRET: 'test-secret',
    COMPILER_BASE_URL: `http://127.0.0.1:${compilerServer.address().port}`,
    COMPILER_API_KEY: 'test',
    COMPILER_TIMEOUT_MS: '300',
    SUBMIT_RATE_LIMIT_PER_MINUTE: '100',
    REDIS_URL: '',
  });
  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  await mongoose.connection.dropDatabase();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  const app = require('../src/app');
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
}

async function stop() {
  server?.closeAllConnections();
  server?.close();
  compilerServer.closeAllConnections();
  compilerServer.close();
  await require('mongoose').disconnect();
}

async function request(method, path, { token, body } = {}) {
  const isForm = body instanceof FormData;
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    body: isForm ? body : body && JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // binary or empty response
  }
  return { status: res.status, data };
}

let counter = 0;
async function createAdmin(role = 'admin') {
  const User = require('../src/models/User');
  counter += 1;
  const email = `admin${counter}@test.local`;
  await User.create({ name: 'Admin', email, role, passwordHash: await User.hashPassword('pw') });
  // Signed directly: logging in for every test would trip the login rate limiter.
  const user = await User.findOne({ email });
  const token = require('jsonwebtoken').sign({ sub: String(user._id) }, process.env.JWT_SECRET);
  return { email, user, token };
}

const QUESTIONS = {
  mcq: { type: 'mcq', marks: 4, negativeMarks: 1, options: [{ text: 'a', isCorrect: true }, { text: 'b', isCorrect: false }] },
  blank: { type: 'fill_blank', marks: 2, expectedAnswer: 'New Delhi|Delhi' },
  essay: { type: 'subjective', marks: 5 },
  file: { type: 'file_upload', marks: 3 },
  code: {
    type: 'coding',
    marks: 10,
    allowedLanguages: ['python'],
    starterCode: [{ language: 'python', version: 'latest', code: 'starter' }],
    testCases: [{ input: '', expectedOutput: '5', isHidden: true }],
  },
};

/** Creates an exam with the given question kinds and one candidate who has started it. */
async function startExam(kinds, overrides = {}, { open = true } = {}) {
  const admin = await createAdmin();
  const q = {};
  for (const kind of kinds) {
    const body = { title: kind, statement: kind, ...QUESTIONS[kind] };
    q[kind] = (await request('POST', '/questions', { token: admin.token, body })).data;
  }
  const exam = (
    await request('POST', '/exams', {
      token: admin.token,
      body: { title: 'Exam', durationMinutes: 60, questions: kinds.map((k) => q[k]._id), ...overrides },
    })
  ).data;
  const invited = await request('POST', `/exams/${exam._id}/candidates`, {
    token: admin.token,
    body: { candidates: [{ name: 'Cand', email: 'Cand@Test.local' }] },
  });
  const [candidate] = invited.data.candidates;
  const path = `/exam/${candidate.examLink.split('/').pop()}`;
  if (open) await request('GET', path);

  const save = (kind, answer) => request('POST', `${path}/answers`, { body: { questionId: q[kind]._id, ...answer } });
  const submission = async () =>
    (await request('GET', `/exams/${exam._id}/candidates/${candidate.id}/submission`, { token: admin.token })).data;
  return { admin, exam, candidate, path, q, save, submission };
}

async function waitFor(check, message) {
  for (let i = 0; i < 100; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

/** Resolves with the submission once background grading has finished. */
const graded = (ctx) =>
  waitFor(async () => {
    const s = await ctx.submission();
    return s.submission?.isFinal && s.submission.gradingStatus === 'complete' && s;
  }, 'grading');

/** Moves a candidate's start time into the past. */
const rewindStart = (ctx, minutes) =>
  require('../src/models/Candidate').updateOne(
    { _id: ctx.candidate.id },
    { startedAt: new Date(Date.now() - minutes * 60 * 1000) }
  );

module.exports = { start, stop, request, createAdmin, startExam, graded, waitFor, rewindStart, compiler };
