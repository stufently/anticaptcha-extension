// Ограниченное ожидание ответа, который сейчас может не прийти: фон просыпается, получателя ещё нет.
const PAUSE_MS = 100;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Сообщение фону может не только упасть, но и повиснуть: без срока его обрывал бы таймаут теста.
async function within(ms, action) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms, null); });
  try {
    return await Promise.race([action().catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Первый непустой ответ read() или null, если за timeoutMs его не было. */
export async function readUntil(read, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await within(Math.max(1, deadline - Date.now()), async () => read());
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(PAUSE_MS);
  }
}
