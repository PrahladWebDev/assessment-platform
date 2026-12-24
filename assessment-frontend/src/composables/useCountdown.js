import { ref, computed } from 'vue';

/**
 * Drives the exam countdown. `endsAt` is an absolute Date computed once from
 * server-provided startedAt + durationMinutes, so the timer survives page
 * refreshes. `clockOffsetMs` (server time minus local time) corrects for a wrong clock on
 * the candidate's machine; the server enforces the deadline itself either way.
 * Call `stop()` when done — this is created after an await, too late for lifecycle hooks.
 */
export function useCountdown(endsAt, clockOffsetMs, onExpire) {
  const serverNow = () => Date.now() + clockOffsetMs;
  const now = ref(serverNow());
  let intervalId = null;

  const remainingMs = computed(() => Math.max(0, endsAt.getTime() - now.value));
  const remainingSeconds = computed(() => Math.floor(remainingMs.value / 1000));

  const label = computed(() => {
    const s = remainingSeconds.value;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  });

  // Thresholds tuned for a typical 30–120 min exam: calm until 10 min left, then it matters.
  const severity = computed(() => {
    if (remainingSeconds.value <= 60) return 'critical';
    if (remainingSeconds.value <= 600) return 'warning';
    return 'normal';
  });

  let expired = false;
  intervalId = setInterval(() => {
    now.value = serverNow();
    if (!expired && remainingMs.value <= 0) {
      expired = true;
      clearInterval(intervalId);
      onExpire?.();
    }
  }, 1000);

  const stop = () => clearInterval(intervalId);

  return { stop, remainingMs, remainingSeconds, label, severity };
}
