const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

before(h.start);
after(h.stop);

test("admins cannot reach each other's exams; a superadmin can", async () => {
  const ctx = await h.startExam(['mcq']);
  const other = await h.createAdmin();
  const boss = await h.createAdmin('superadmin');
  const base = `/exams/${ctx.exam._id}`;
  const candidate = `${base}/candidates/${ctx.candidate.id}`;

  const attempts = [
    ['GET', base],
    ['PUT', base],
    ['DELETE', base],
    ['GET', `${base}/candidates`],
    ['GET', `${base}/report`],
    ['GET', `${base}/report/xlsx`],
    ['GET', `${candidate}/submission`],
    ['GET', `${candidate}/recordings`],
  ];
  for (const [method, path] of attempts) {
    const res = await h.request(method, path, { token: other.token, body: method === 'PUT' ? {} : undefined });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  assert.equal((await h.request('GET', base, { token: ctx.admin.token })).status, 200);
  assert.equal((await h.request('GET', base, { token: boss.token })).status, 200);
  const listed = async (who) =>
    (await h.request('GET', '/exams', { token: who.token })).data.some((e) => e._id === ctx.exam._id);
  assert.equal(await listed(other), false);
  assert.equal(await listed(boss), true);
});

test("a recording of someone else's exam cannot be downloaded", async () => {
  const ctx = await h.startExam(['mcq']);
  const rec = await require('../src/models/Recording').create({
    exam: ctx.exam._id,
    candidate: ctx.candidate.id,
    type: 'webcam',
    filePath: 'x.webm',
    startedAt: new Date(),
  });
  const res = await h.request('GET', `/recordings/${rec._id}/download`, { token: (await h.createAdmin()).token });
  assert.equal(res.data.message, 'Recording not found.');
});

test('questions are shared to read but only their creator can change them', async () => {
  const ctx = await h.startExam(['mcq']);
  const other = await h.createAdmin();
  const path = `/questions/${ctx.q.mcq._id}`;
  assert.equal((await h.request('GET', path, { token: other.token })).status, 200);
  assert.equal((await h.request('PUT', path, { token: other.token, body: { title: 'x' } })).status, 403);
  assert.equal((await h.request('DELETE', path, { token: other.token })).status, 403);
  assert.equal((await h.request('PUT', path, { token: ctx.admin.token, body: { title: 'x' } })).data.title, 'x');
});

test('exam ownership cannot be changed through the API', async () => {
  const ctx = await h.startExam(['mcq']);
  const other = await h.createAdmin();
  const body = { createdBy: other.user._id, title: 'Renamed' };
  const res = await h.request('PUT', `/exams/${ctx.exam._id}`, { token: ctx.admin.token, body });
  assert.equal(res.data.title, 'Renamed');
  assert.equal(res.data.createdBy, String(ctx.admin.user._id));
});

test('only a superadmin can add admins', async () => {
  const body = { name: 'N', email: 'new@test.local', password: 'pw' };
  const asRole = async (role) =>
    (await h.request('POST', '/auth/register', { token: (await h.createAdmin(role)).token, body })).status;
  assert.equal(await asRole('admin'), 403);
  assert.equal(await asRole('superadmin'), 201);
});

test('login works, and a disabled admin cannot log in', async () => {
  const admin = await h.createAdmin();
  const login = () => h.request('POST', '/auth/login', { body: { email: admin.email, password: 'pw' } });
  assert.equal((await login()).status, 200);
  await require('../src/models/User').updateOne({ email: admin.email }, { isActive: false });
  assert.equal((await login()).status, 401);
});

test('removing a question from an exam sticks and updates the total', async () => {
  const ctx = await h.startExam(['mcq', 'essay']);
  const res = await h.request('PUT', `/exams/${ctx.exam._id}`, {
    token: ctx.admin.token,
    body: { questions: [ctx.q.essay._id] },
  });
  assert.deepEqual(res.data.questions, [ctx.q.essay._id]);
  assert.equal(res.data.totalMarks, 5);
});

test('inviting someone publishes a draft exam', async () => {
  const ctx = await h.startExam(['mcq']);
  assert.equal((await h.request('GET', `/exams/${ctx.exam._id}`, { token: ctx.admin.token })).data.status, 'active');
});

test('the Excel report copes with titles Excel rejects as sheet names', async () => {
  const ctx = await h.startExam(['mcq'], { title: 'Q1/Q2: what? [draft]' });
  assert.equal((await h.request('GET', `/exams/${ctx.exam._id}/report/xlsx`, { token: ctx.admin.token })).status, 200);
});

test('a malformed id is a client error, not a server error', async () => {
  const { token } = await h.createAdmin();
  assert.equal((await h.request('GET', '/questions/nope', { token })).status, 400);
  assert.equal((await h.request('GET', '/exams/nope', { token })).status, 404);
});
