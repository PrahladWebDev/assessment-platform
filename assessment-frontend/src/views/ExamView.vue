<script setup>
import { ref, shallowRef, reactive, computed, onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import examApi from '../api/examApi';
import { useCountdown } from '../composables/useCountdown';
import { useProctoring } from '../composables/useProctoring';
import TimerChip from '../components/TimerChip.vue';
import QuestionNavigator from '../components/QuestionNavigator.vue';
import McqQuestion from '../components/McqQuestion.vue';
import SubjectiveQuestion from '../components/SubjectiveQuestion.vue';
import CodingQuestion from '../components/CodingQuestion.vue';
import FileUploadQuestion from '../components/FileUploadQuestion.vue';
import ViolationBanner from '../components/ViolationBanner.vue';
import RecordingIndicator from '../components/RecordingIndicator.vue';
import ProctoringGate from './ProctoringGate.vue';
import EmailGate from './EmailGate.vue';

const props = defineProps({ token: { type: String, required: true } });
const router = useRouter();

// Email confirmation gate — runs before anything about the exam is fetched, so a
// wrong-person click never sees exam content or flips the candidate's status to
// "started". See verifyEmail() and candidateExamController.js's verify-email handler.
const emailVerified = ref(false);
const emailVerifying = ref(false);
const emailError = ref('');

const loading = ref(true);
const loadError = ref('');
const exam = ref(null);
const questions = ref([]);
const currentIndex = ref(0);

// answers[questionId] = { selectedOptionIds?, textAnswer?, code?, language? }
const answers = reactive({});
const answeredIds = computed(() => {
  const set = new Set();
  for (const [qid, a] of Object.entries(answers)) {
    const hasContent =
      (a.selectedOptionIds && a.selectedOptionIds.length) ||
      (a.textAnswer && a.textAnswer.trim()) ||
      (a.code && a.code.trim()) ||
      a.fileUrl;
    if (hasContent) set.add(qid);
  }
  return set;
});

const currentQuestion = computed(() => questions.value[currentIndex.value]);

const timer = shallowRef(null);
const submitting = ref(false);
const submitError = ref('');

const proctoringNeeded = computed(() => {
  const p = exam.value?.proctoring;
  return !!(p && (p.webcam || p.screenShare || p.fullscreenRequired));
});
const proctoringReady = ref(false);
const proctoringStarting = ref(false);
let proctoring = null;

// Don't auto-load on mount — wait for the email gate to confirm identity first.

async function verifyEmail(email) {
  emailVerifying.value = true;
  emailError.value = '';
  try {
    await examApi.verifyEmail(props.token, email);
    emailVerified.value = true;
    await load();
  } catch (err) {
    emailError.value =
      err.response?.data?.message || 'That email does not match the invite for this link.';
  } finally {
    emailVerifying.value = false;
  }
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const data = await examApi.getExam(props.token);
    exam.value = data.exam;
    questions.value = data.questions;

    for (const { questionId, ...saved } of data.answers) answers[questionId] = saved;

    const clockOffsetMs = new Date(data.serverTime).getTime() - Date.now();
    timer.value = useCountdown(new Date(data.deadline), clockOffsetMs, handleAutoSubmit);

    proctoring = useProctoring(props.token, exam.value.proctoring || {}, handleAutoSubmit);
    proctoring.violationCount.value = data.candidate.violationCount;
    proctoringReady.value = !proctoringNeeded.value; // nothing to grant → skip straight to exam
  } catch (err) {
    loadError.value = err.response?.data?.message || 'Could not load this exam. Check your link and try again.';
  } finally {
    loading.value = false;
  }
}

async function beginProctoredExam() {
  proctoringStarting.value = true;
  try {
    await proctoring.start();
  } finally {
    proctoringStarting.value = false;
    proctoringReady.value = true;
  }
}

function answerFor(question) {
  if (!answers[question._id]) {
    answers[question._id] =
      question.type === 'coding'
        ? { code: '', language: '' }
        : question.type === 'file_upload'
        ? { fileUrl: '', originalName: '' }
        : ['mcq', 'multi_select', 'true_false'].includes(question.type)
        ? { selectedOptionIds: [] }
        : { textAnswer: '' };
  }
  return answers[question._id];
}

// Debounced autosave: fires 800ms after the candidate stops typing/selecting, per
// question, so we don't hammer the API on every keystroke. A question stays in `unsaved`
// until the server has its latest content; failed saves are retried and shown on screen.
const SAVE_DELAY_MS = 800;
const SAVE_RETRY_MS = 5000;
const saveTimers = {};
const saving = {}; // questionId -> promise of the save in flight
const unsaved = reactive(new Set());
const saveFailed = ref(false);
let finished = false;

const isEnded = (err) => err.response?.data?.code === 'EXAM_ENDED';

function scheduleSave(question, delay = SAVE_DELAY_MS) {
  if (finished) return;
  unsaved.add(question._id);
  clearTimeout(saveTimers[question._id]);
  saveTimers[question._id] = setTimeout(() => {
    doSave(question).catch(() => {}); // already handled there
  }, delay);
}

async function doSave(question) {
  const id = question._id;
  clearTimeout(saveTimers[id]);
  // One save at a time per question, so an older one can't land after a newer one.
  while (saving[id]) await saving[id].catch(() => {});
  if (!unsaved.has(id)) return;

  unsaved.delete(id); // an edit made while this is in flight adds it back
  saving[id] = examApi.saveAnswer(props.token, { questionId: id, ...answers[id] });
  try {
    await saving[id];
    saveFailed.value = false;
  } catch (err) {
    // Refused for good (e.g. the question was removed from the exam): retrying can't help
    // and must not keep the candidate from submitting the rest.
    if ([400, 404].includes(err.response?.status)) return;
    unsaved.add(id);
    if (isEnded(err)) {
      finish();
    } else {
      saveFailed.value = true;
      scheduleSave(question, SAVE_RETRY_MS);
    }
    throw err;
  } finally {
    delete saving[id];
  }
}

// Sends everything not yet saved. Rejects if any of it could not be saved.
async function flushSaves() {
  await Promise.all(
    questions.value.filter((q) => unsaved.has(q._id) || saving[q._id]).map((q) => doSave(q))
  );
}

function onMcqChange(question, val) {
  answerFor(question).selectedOptionIds = val;
  scheduleSave(question);
}
function onTextChange(question, val) {
  answerFor(question).textAnswer = val;
  scheduleSave(question);
}
function onCodeChange(question, val) {
  const a = answerFor(question);
  a.code = val.code;
  a.language = val.language;
  scheduleSave(question);
}
function onFileChange(question, val) {
  const a = answerFor(question);
  a.fileUrl = val.fileUrl;
  a.originalName = val.originalName;
  // No debounced autosave here — the upload endpoint already persisted the answer
  // as soon as the file finished uploading.
}

function selectQuestion(i) {
  currentIndex.value = i;
}

async function handleAutoSubmit() {
  await doSubmit(true);
}

function confirmSubmit() {
  const unanswered = questions.value.length - answeredIds.value.size;
  const msg =
    unanswered > 0
      ? `You have ${unanswered} unanswered question(s). Submit anyway? This can't be undone.`
      : "Submit your exam now? This can't be undone.";
  if (window.confirm(msg)) doSubmit(false);
}

let autoSubmitDue = false;
async function doSubmit(isAuto) {
  if (isAuto) autoSubmitDue = true;
  if (submitting.value || finished) return;
  submitting.value = true;
  submitError.value = '';
  try {
    try {
      await flushSaves();
    } catch (err) {
      // Never hand in an exam the candidate believes contains their latest edits when it
      // doesn't. Once time is up, though, an answer the server refuses can't hold it back.
      if (!isEnded(err) && !(isAuto && err.response)) throw err;
    }
    if (!finished) {
      await examApi.submitExam(props.token).catch((err) => {
        // Already finalized by the server (time up, or too many violations).
        if (!isEnded(err)) throw err;
      });
      finish();
    }
  } catch (err) {
    submitError.value = isAuto
      ? 'Time is up but we could not reach the server to submit automatically. Please check your connection — we will keep retrying.'
      : err.response?.data?.message || 'Could not submit. Please check your connection and try again.';
  } finally {
    submitting.value = false;
    // Also covers time running out while a manual submit was failing.
    if (autoSubmitDue && !finished) setTimeout(() => doSubmit(true), SAVE_RETRY_MS);
  }
}

// The exam is over on the server. Recording is stopped only now, so a failed submit never
// leaves the candidate working unrecorded; the server still accepts the final segment.
async function finish() {
  if (finished) return;
  finished = true;
  submitting.value = true;
  timer.value?.stop();
  Object.values(saveTimers).forEach(clearTimeout);
  await proctoring?.stopAll();
  router.push({ name: 'submitted', params: { token: props.token } });
}

function warnBeforeLeaving(e) {
  if (!finished && unsaved.size > 0) e.preventDefault();
}
onMounted(() => window.addEventListener('beforeunload', warnBeforeLeaving));
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', warnBeforeLeaving);
  timer.value?.stop();
  proctoring?.stopAll();
});
</script>

<template>
  <EmailGate
    v-if="!emailVerified"
    :verifying="emailVerifying"
    :error="emailError"
    @confirm="verifyEmail"
  />

  <div v-else-if="loading" class="state">Loading your exam…</div>
  <div v-else-if="loadError" class="state error">{{ loadError }}</div>

  <ProctoringGate
    v-else-if="!proctoringReady"
    :proctoring="exam.proctoring"
    :starting="proctoringStarting"
    @begin="beginProctoredExam"
  />

  <div v-else class="layout">
    <ViolationBanner
      v-if="proctoring && proctoring.violationCount.value > 0"
      class="banner-area"
      :message="proctoring.lastWarning.value"
      :count="proctoring.violationCount.value"
      :threshold="exam.proctoring?.maxViolations || 3"
    />
    <header class="topbar">
      <div class="title">{{ exam.title }}</div>
      <div class="topbar-right">
        <RecordingIndicator
          v-if="proctoring"
          :webcam-required="!!exam.proctoring?.webcam"
          :webcam-granted="proctoring.webcamGranted.value"
          :screen-required="!!exam.proctoring?.screenShare"
          :screen-granted="proctoring.screenGranted.value"
        />
        <TimerChip v-if="timer" :label="timer.label.value" :severity="timer.severity.value" />
      </div>
    </header>

    <aside class="sidebar">
      <div class="progress">{{ answeredIds.size }} / {{ questions.length }} answered</div>
      <QuestionNavigator
        :questions="questions"
        :current-index="currentIndex"
        :answered-ids="answeredIds"
        @select="selectQuestion"
      />
      <p v-if="saveFailed" class="submit-error" role="alert">
        Your latest changes are not saved yet. Check your connection — we will keep retrying.
      </p>
      <button class="submit-btn" :disabled="submitting" @click="confirmSubmit">
        {{ submitting ? 'Submitting…' : 'Submit exam' }}
      </button>
      <p v-if="submitError" class="submit-error">{{ submitError }}</p>
    </aside>

    <main class="content" v-if="currentQuestion">
      <div class="q-meta">
        <span class="q-type">{{ currentQuestion.type.replace('_', ' ') }}</span>
        <span class="q-marks">{{ currentQuestion.marks }} marks</span>
      </div>
      <h2 class="q-title">{{ currentQuestion.title }}</h2>

      <div v-if="currentQuestion.media?.length" class="q-media">
        <figure v-for="(m, i) in currentQuestion.media" :key="i" class="q-media-item">
          <img v-if="m.kind === 'image'" :src="m.url" :alt="m.caption || currentQuestion.title" />
          <video v-else :src="m.url" controls preload="metadata" />
          <figcaption v-if="m.caption">{{ m.caption }}</figcaption>
        </figure>
      </div>

      <p class="q-statement">{{ currentQuestion.statement }}</p>

      <div v-if="currentQuestion.constraints" class="q-constraints">
        <strong>Constraints:</strong> {{ currentQuestion.constraints }}
      </div>

      <div v-if="currentQuestion.examples?.length" class="q-examples">
        <div v-for="(ex, i) in currentQuestion.examples" :key="i" class="example">
          <div><span class="ex-label">Input</span><pre>{{ ex.input }}</pre></div>
          <div><span class="ex-label">Output</span><pre>{{ ex.output }}</pre></div>
        </div>
      </div>

      <McqQuestion
        v-if="['mcq', 'multi_select', 'true_false'].includes(currentQuestion.type)"
        :key="currentQuestion._id"
        :question="currentQuestion"
        :model-value="answerFor(currentQuestion).selectedOptionIds"
        @update:model-value="(v) => onMcqChange(currentQuestion, v)"
      />

      <SubjectiveQuestion
        v-else-if="['subjective', 'fill_blank'].includes(currentQuestion.type)"
        :key="currentQuestion._id"
        :multiline="currentQuestion.type === 'subjective'"
        :model-value="answerFor(currentQuestion).textAnswer"
        @update:model-value="(v) => onTextChange(currentQuestion, v)"
      />

      <CodingQuestion
        v-else-if="currentQuestion.type === 'coding'"
        :key="currentQuestion._id"
        :token="token"
        :question="currentQuestion"
        :model-value="answerFor(currentQuestion)"
        @update:model-value="(v) => onCodeChange(currentQuestion, v)"
      />

      <FileUploadQuestion
        v-else-if="currentQuestion.type === 'file_upload'"
        :key="currentQuestion._id"
        :token="token"
        :question-id="currentQuestion._id"
        :model-value="answerFor(currentQuestion)"
        @update:model-value="(v) => onFileChange(currentQuestion, v)"
      />

      <div class="nav-buttons">
        <button :disabled="currentIndex === 0" @click="currentIndex--">Previous</button>
        <button :disabled="currentIndex === questions.length - 1" @click="currentIndex++">Next</button>
      </div>
    </main>
  </div>
</template>

<style scoped>
.state {
  min-height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-family: var(--font-display);
}
.state.error {
  color: var(--signal-red);
}

.layout {
  min-height: 100%;
  display: grid;
  grid-template-columns: 240px 1fr;
  grid-template-rows: auto auto 1fr;
  grid-template-areas:
    'banner banner'
    'topbar topbar'
    'sidebar content';
}

.banner-area {
  grid-area: banner;
}

.topbar {
  grid-area: topbar;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 28px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}

.title {
  font-family: var(--font-display);
  font-weight: 600;
  font-size: 1.05rem;
}

.topbar-right {
  display: flex;
  align-items: center;
  gap: 14px;
}

.sidebar {
  grid-area: sidebar;
  padding: 24px 18px;
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.progress {
  font-size: 0.8rem;
  color: var(--text-muted);
  font-family: var(--font-mono);
}

.submit-btn {
  margin-top: auto;
  padding: 13px;
  background: var(--signal-green);
  color: var(--ink);
  border: none;
  border-radius: var(--radius-sm);
  font-weight: 600;
}

.submit-btn:disabled {
  opacity: 0.6;
}

.submit-error {
  color: var(--signal-red);
  font-size: 0.78rem;
  line-height: 1.4;
}

.content {
  grid-area: content;
  padding: 32px 40px;
  max-width: 900px;
}

.q-meta {
  display: flex;
  gap: 14px;
  margin-bottom: 14px;
}

.q-type {
  text-transform: uppercase;
  font-size: 0.7rem;
  letter-spacing: 0.08em;
  color: var(--accent);
  font-family: var(--font-display);
}

.q-marks {
  font-size: 0.75rem;
  color: var(--text-muted);
}

.q-title {
  font-family: var(--font-display);
  font-size: 1.4rem;
  margin: 0 0 14px;
}

.q-statement {
  line-height: 1.6;
  color: var(--text);
  white-space: pre-wrap;
}

.q-media {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  margin: 0 0 18px;
}

.q-media-item {
  margin: 0;
  max-width: 420px;
}

.q-media-item img,
.q-media-item video {
  display: block;
  width: 100%;
  max-height: 320px;
  object-fit: contain;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--panel);
}

.q-media-item figcaption {
  margin-top: 6px;
  font-size: 0.78rem;
  color: var(--text-muted);
}

.q-constraints {
  margin-top: 14px;
  font-size: 0.85rem;
  color: var(--text-muted);
}

.q-examples {
  margin-top: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.example {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.ex-label {
  display: block;
  font-size: 0.7rem;
  text-transform: uppercase;
  color: var(--text-faint);
  margin-bottom: 4px;
}

.example pre {
  margin: 0;
  padding: 10px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  font-family: var(--font-mono);
  font-size: 0.82rem;
}

.nav-buttons {
  display: flex;
  gap: 12px;
  margin-top: 28px;
}

.nav-buttons button {
  padding: 10px 20px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 0.85rem;
}

.nav-buttons button:disabled {
  opacity: 0.4;
}

@media (max-width: 800px) {
  .layout {
    grid-template-columns: 1fr;
    grid-template-areas:
      'banner'
      'topbar'
      'sidebar'
      'content';
  }
  .sidebar {
    border-right: none;
    border-bottom: 1px solid var(--border);
  }
}
</style>
