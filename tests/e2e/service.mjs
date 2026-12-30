// Контрольное чтение задачи у сервиса: мимо браузера и расширения. Тело ответа и исходная ошибка fetch
// (в ней адрес сервиса) в сообщения не попадают.
import { ABSENT, safeServiceStatus } from './safe.mjs';

const REQUEST_TIMEOUT_MS = 15_000;
const HTTP_OK = 200;

const filled = value => typeof value === 'string' && value.trim() !== '';

export function createServiceReader({ url, key, taskPath, fetchImpl = globalThis.fetch }) {
  const baseUrl = url.trim().replace(/\/+$/, '');
  const authorization = `Bearer ${key.trim()}`;

  async function fetchTask(taskId) {
    let status = null;
    let body;
    try {
      const response = await fetchImpl(`${baseUrl}${taskPath}/${taskId}`, {
        headers: { Authorization: authorization },
        redirect: 'error', // как у расширения: с редиректом ушёл бы и ключ
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      ({ status } = response);
      body = await response.json();
    } catch {
      throw new Error(`Сервис не отдал задачу ${taskId} (HTTP ${status ?? ABSENT})`);
    }
    if (status !== HTTP_OK) throw new Error(`Сервис не отдал задачу ${taskId} (HTTP ${status})`);
    // Ответ другой задачи с тем же текстом иначе сошёл бы за свой.
    if (body?.task_id !== taskId) throw new Error(`Сервис ответил не о задаче ${taskId}`);
    return body;
  }

  /** Ответ решённой задачи: field — 'token' или 'text' (docs/API.md). */
  async function answer(taskId, field) {
    const { status, result } = await fetchTask(taskId);
    if (status !== 'solved') throw new Error(`Задача ${taskId} не решена, статус: ${safeServiceStatus(status)}`);
    if (!filled(result?.[field])) throw new Error(`У решённой задачи ${taskId} нет ${field}`);
    return result[field];
  }

  return { fetchTask, answer };
}

/**
 * Правда ли у сервиса нет текста для задачи: null — правда, иначе чем ответ противоречит отказу.
 * Нестроковый text расширение тоже считает отсутствием решения (api-client.js, empty_solution).
 */
export function contradictsRefusal({ status, result }) {
  if (filled(result?.text)) return `текст есть, статус: ${safeServiceStatus(status)}`;
  return status === 'failed' || status === 'solved' ? null : `задача не завершена, статус: ${safeServiceStatus(status)}`;
}
