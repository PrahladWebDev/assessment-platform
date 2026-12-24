const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const h = require('./helpers');

before(h.start);
after(h.stop);
beforeEach(() => {
  h.compiler.mode = 'ok';
});

const sweep = () => require('../src/jobs/examSweep').sweepExams();
const candidateDoc = (ctx) => require('../src/models/Candidate').findById(ctx.candidate.id);

test('reopening the exam returns saved answers, question order and the deadline', async () => {
  const ctx = await h.startExam(['essay', 'code', 'mcq']);
  await ctx.save('code', { code: 'mine', language: 'python' });
  await ctx.save('essay', { textAnswer: 'hello' });

  const { data } = await h.request('GET', ctx.path);
  assert.deepEqual(data.questions.map((q) => q.type), ['subjective', 'coding', 'mcq']);
  const byId = Object.fromEntries(data.answers.map((a) => [a.questionId, a]));
  assert.equal(byId[ctx.q.code._id].code, 'mine');
  assert.equal(byId[ctx.q.code._id].language, 'python');
  assert.equal(byId[ctx.q.essay._id].textAnswer, 'hello');
  assert.equal(new Date(data.deadline) - new Date(data.candidate.startedAt), 60 * 60 * 1000);
  assert.ok(!JSON.stringify(data).includes('expectedAnswer'));
});

test('skipped questions count towards the total', async () => {
  const ctx = await h.startExam(['mcq', 'essay', 'code']);
  await ctx.save('mcq', { selectedOptionIds: [ctx.q.mcq.options[0]._id] });
  assert.equal((await h.request('POST', `${ctx.path}/submit`)).status, 200);
  const { submission } = await h.graded(ctx);
  assert.equal(submission.totalMarksAwarded, 4);
  assert.equal(submission.totalMarksPossible, 19);
});

test('submitting with no answers works and scores 0', async () => {
  const ctx = await h.startExam(['mcq']);
  assert.equal((await h.request('POST', `${ctx.path}/submit`)).status, 200);
  const { submission } = await h.graded(ctx);
  assert.equal(submission.totalMarksAwarded, 0);
  assert.equal(submission.totalMarksPossible, 4);
});

test('fill in the blank is graded, ignoring case and spacing', async () => {
  for (const [text, marks] of [['  new   DELHI ', 2], ['delhi', 2], ['Mumbai', 0]]) {
    const ctx = await h.startExam(['blank']);
    await ctx.save('blank', { textAnswer: text });
    await h.request('POST', `${ctx.path}/submit`);
    const s = await h.graded(ctx);
    assert.equal(s.submission.totalMarksAwarded, marks, text);
    assert.equal(s.answers[0].needsManualGrading, false);
  }
});

test('negative marks apply only when the exam enables them', async () => {
  for (const [negativeMarking, marks] of [[true, -1], [false, 0]]) {
    const ctx = await h.startExam(['mcq'], { negativeMarking });
    await ctx.save('mcq', { selectedOptionIds: [ctx.q.mcq.options[1]._id] });
    await h.request('POST', `${ctx.path}/submit`);
    assert.equal((await h.graded(ctx)).submission.totalMarksAwarded, marks);
  }
});

test('answers are refused after the time limit and the exam is submitted', async () => {
  const ctx = await h.startExam(['essay']);
  await ctx.save('essay', { textAnswer: 'in time' });
  await h.rewindStart(ctx, 62);

  const late = await ctx.save('essay', { textAnswer: 'too late' });
  assert.equal(late.status, 403);
  assert.equal(late.data.code, 'EXAM_ENDED');
  const s = await h.graded(ctx);
  assert.equal(s.answers[0].textAnswer, 'in time');
  assert.equal(s.candidate.status, 'auto_submitted');
});

test('a submit within the grace period is accepted', async () => {
  const ctx = await h.startExam(['essay']);
  await h.rewindStart(ctx, 60.1);
  assert.equal((await ctx.save('essay', { textAnswer: 'x' })).status, 200);
  assert.equal((await h.request('POST', `${ctx.path}/submit`)).status, 200);
});

test('the sweep submits and grades abandoned attempts, including old expired ones', async () => {
  const ctx = await h.startExam(['mcq']);
  await ctx.save('mcq', { selectedOptionIds: [ctx.q.mcq.options[0]._id] });
  await h.rewindStart(ctx, 90);
  await require('../src/models/Candidate').updateOne({ _id: ctx.candidate.id }, { status: 'expired' });
  await sweep();
  const s = await h.graded(ctx);
  assert.equal(s.submission.totalMarksAwarded, 4);
  assert.equal(s.candidate.status, 'auto_submitted');
});

test('the sweep leaves running attempts alone', async () => {
  const ctx = await h.startExam(['mcq']);
  await sweep();
  assert.equal((await candidateDoc(ctx)).status, 'started');
});

test('the exam window closing mid-attempt still grades the attempt', async () => {
  const ctx = await h.startExam(['mcq']);
  await ctx.save('mcq', { selectedOptionIds: [ctx.q.mcq.options[0]._id] });
  await h.request('PUT', `/exams/${ctx.exam._id}`, {
    token: ctx.admin.token,
    body: { endsAt: new Date(Date.now() - 5 * 60 * 1000) },
  });
  await sweep();
  assert.equal((await h.graded(ctx)).submission.totalMarksAwarded, 4);
});

test('a compiler outage does not block submitting; grading resumes later', async () => {
  const ctx = await h.startExam(['code', 'mcq']);
  await ctx.save('code', { code: '5', language: 'python' });
  await ctx.save('mcq', { selectedOptionIds: [ctx.q.mcq.options[0]._id] });
  h.compiler.mode = 'down';
  assert.equal((await h.request('POST', `${ctx.path}/submit`)).status, 200);

  const partial = await h.waitFor(async () => {
    const s = await ctx.submission();
    return s.submission.totalMarksAwarded === 4 && s;
  }, 'partial grading');
  assert.equal(partial.submission.gradingStatus, 'pending');

  h.compiler.mode = 'ok';
  await sweep();
  assert.equal((await h.graded(ctx)).submission.totalMarksAwarded, 14);
});

test('code that always times out fails its test cases instead of retrying forever', async () => {
  const ctx = await h.startExam(['code']);
  await ctx.save('code', { code: '5', language: 'python' });
  await require('../src/services/compilerService').getRuntimes();
  h.compiler.mode = 'slow';
  await h.request('POST', `${ctx.path}/submit`);
  await h.waitFor(async () => {
    await sweep();
    return (await ctx.submission()).submission.gradingStatus === 'complete';
  }, 'timeouts to settle');
  const s = await h.graded(ctx);
  assert.equal(s.submission.totalMarksAwarded, 0);
  assert.equal(s.answers[0].isCorrect, false);
});

test('code that can never be judged ends up in manual grading', async () => {
  const ctx = await h.startExam(['code']);
  await ctx.save('code', { code: '5', language: 'python' });
  h.compiler.mode = 'down';
  await h.request('POST', `${ctx.path}/submit`);
  await require('../src/models/Submission').updateOne({ candidate: ctx.candidate.id }, { gradingAttempts: 29 });
  await h.waitFor(async () => {
    await sweep();
    return (await ctx.submission()).submission.gradingStatus === 'complete';
  }, 'attempts to run out');
  const s = await ctx.submission();
  assert.equal(s.answers[0].needsManualGrading, true);

  const res = await h.request('POST', `/exams/${ctx.exam._id}/candidates/${ctx.candidate.id}/submission/grade`, {
    token: ctx.admin.token,
    body: { questionId: ctx.q.code._id, marksAwarded: 7 },
  });
  assert.equal(res.data.totalMarksAwarded, 7);
});

test('parallel autosaves for different questions are all kept', async () => {
  const ctx = await h.startExam(['mcq', 'blank', 'essay', 'code']);
  const results = await Promise.all([
    ctx.save('mcq', { selectedOptionIds: [ctx.q.mcq.options[0]._id] }),
    ctx.save('blank', { textAnswer: 'a' }),
    ctx.save('essay', { textAnswer: 'b' }),
    ctx.save('code', { code: 'c', language: 'python' }),
    ctx.save('essay', { textAnswer: 'b' }),
  ]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal((await h.request('GET', ctx.path)).data.answers.length, 4);
});

test('answers cannot change after submitting, and submitting twice is refused', async () => {
  const ctx = await h.startExam(['essay']);
  await h.request('POST', `${ctx.path}/submit`);
  assert.equal((await ctx.save('essay', { textAnswer: 'x' })).data.code, 'EXAM_ENDED');
  assert.match((await h.request('POST', `${ctx.path}/submit`)).data.message, /already/);
});

test('simultaneous violations are all counted and trigger auto-submit', async () => {
  const ctx = await h.startExam(['mcq'], { proctoring: { maxViolations: 3 } });
  const report = () => h.request('POST', `${ctx.path}/violations`, { body: { type: 'tab_hidden' } });
  const results = await Promise.all([report(), report(), report()]);
  assert.ok(results.some((r) => r.data.autoSubmitted));
  const doc = await candidateDoc(ctx);
  assert.equal(doc.violationCount, 3);
  assert.equal(doc.status, 'auto_submitted');
});

test('a closed exam refuses new candidates but not ones already inside', async () => {
  const close = (ctx) =>
    h.request('PUT', `/exams/${ctx.exam._id}`, { token: ctx.admin.token, body: { status: 'closed' } });
  const waiting = await h.startExam(['mcq'], {}, { open: false });
  await close(waiting);
  assert.equal((await h.request('GET', waiting.path)).status, 403);
  const inside = await h.startExam(['mcq']);
  await close(inside);
  assert.equal((await h.request('GET', inside.path)).status, 200);
});

test('uploading again replaces the file, rejected files are removed, delete cleans up', async () => {
  const { UPLOAD_ROOT } = require('../src/middleware/uploadAnswer');
  const ctx = await h.startExam(['file', 'essay']);
  const dir = `${UPLOAD_ROOT}/${ctx.candidate.id}`;
  const upload = (kind, name) => {
    const body = new FormData();
    body.append('questionId', ctx.q[kind]._id);
    body.append('file', new Blob(['hi']), name);
    return h.request('POST', `${ctx.path}/upload`, { body });
  };
  assert.equal((await upload('file', 'a.txt')).status, 200);
  await new Promise((r) => setTimeout(r, 5)); // file names are timestamped
  assert.equal((await upload('file', 'b.txt')).status, 200);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal((await upload('essay', 'c.txt')).status, 400);
  assert.equal((await upload('file', 'd.exe')).status, 400);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal((await ctx.save('file', { fileUrl: 'someone/else.txt' })).status, 400);

  await h.request('DELETE', `/exams/${ctx.exam._id}`, { token: ctx.admin.token });
  assert.equal(fs.existsSync(dir), false);
});

test('recordings are only accepted for recorded exams, while they run, within the quota', async () => {
  const Recording = require('../src/models/Recording');
  const upload = (ctx) => {
    const body = new FormData();
    body.append('type', 'webcam');
    body.append('file', new Blob(['x'], { type: 'video/webm' }), 'a.webm');
    return h.request('POST', `${ctx.path}/recordings`, { body });
  };
  assert.equal((await upload(await h.startExam(['mcq']))).status, 403);

  const ctx = await h.startExam(['mcq'], { proctoring: { webcam: true } });
  assert.equal((await upload(ctx)).status, 201);
  await h.request('POST', `${ctx.path}/submit`);
  assert.equal((await upload(ctx)).status, 201, 'last segment lands just after submitting');
  await Recording.updateMany({ candidate: ctx.candidate.id }, { sizeBytes: 5e9 });
  assert.equal((await upload(ctx)).status, 413);
  await Recording.deleteMany({ candidate: ctx.candidate.id });
  await require('../src/models/Candidate').updateOne(
    { _id: ctx.candidate.id },
    { updatedAt: new Date(Date.now() - 11 * 60 * 1000) },
    { timestamps: false }
  );
  assert.equal((await upload(ctx)).status, 403);
  await h.request('DELETE', `/exams/${ctx.exam._id}`, { token: ctx.admin.token });
});
