import { HTTP_STATUS, LIMITS, STATE, TASK_TYPES, TIMING } from '../shared/constants.js';
import { normalizeBaseUrl } from '../shared/config.js';

const TASK_PATH = '/api/v1/task';
const HEALTH_PATH = '/health';
export const API_STATUS = Object.freeze({ PENDING: 'pending', PROCESSING: 'processing', HEALTHY: 'healthy' });
const HTTP_ERRORS = {
  [HTTP_STATUS.UNAUTHORIZED]: 'unauthorized', [HTTP_STATUS.FORBIDDEN]: 'forbidden',
  [HTTP_STATUS.NOT_FOUND]: 'not_found', [HTTP_STATUS.TOO_MANY]: 'quota', [HTTP_STATUS.TOO_LARGE]: 'too_large',
};
const types = new Set(Object.values(TASK_TYPES));
const validId = id => Number.isSafeInteger(id) && id > 0;

function response(kind, httpStatus = null, fields = {}) {
  return { ok: !kind, taskId: null, status: null, token: null, text: null,
    error: kind ? { kind } : null, httpStatus, ...fields };
}

export function createApiClient({ fetchImpl = globalThis.fetch, getConfig, log, now = Date.now }) {
  // GET не обязан возвращать type. После перезапуска его передаёт очередь.
  const known = new Map();

  async function request(path, id, type, inputData) {
    const config = await getConfig();
    const base = normalizeBaseUrl(config.api_base_url);
    const key = config.api_key?.trim();
    if (!base || !key || base.includes(key)) return response('config');
    const health = path === HEALTH_PATH;
    const create = path === TASK_PATH;
    const headers = health ? {} : { Authorization: 'Bearer ' + key };
    const controller = new AbortController();
    const options = { method: create ? 'POST' : 'GET', headers, signal: controller.signal,
      credentials: 'omit', redirect: 'error', cache: 'no-store' };
    if (create) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify({ type, input_data: inputData });
    }
    const started = now();
    const timer = setTimeout(() => controller.abort(), TIMING.REQUEST_TIMEOUT_MS);
    let code = null;
    try {
      const res = await fetchImpl(base + path, options);
      code = res.status;
      if (code < HTTP_STATUS.OK || code >= HTTP_STATUS.REDIRECT) {
        return response(HTTP_ERRORS[code] ?? (code >= HTTP_STATUS.SERVER_ERROR ? 'server' : 'http'), code);
      }
      let data;
      try {
        data = await res.json();
      } catch (error) {
        if (error.name === 'AbortError' || error instanceof TypeError) throw error;
        return response('invalid_json', code);
      }
      const status = data?.status;
      if (health) return status === API_STATUS.HEALTHY ? response(null, code, { status }) : response('invalid_response', code);
      const taskId = data?.task_id ?? id;
      if (!validId(taskId) || (id && taskId !== id)) return response('invalid_response', code);
      const fields = { taskId, status };
      if (status === API_STATUS.PENDING || status === API_STATUS.PROCESSING) {
        if (create) {
          known.set(taskId, type);
          if (known.size > LIMITS.MAX_ACTIVE_TASKS) known.delete(known.keys().next().value);
        }
        return response(null, code, fields);
      }
      known.delete(taskId);
      if (status === STATE.FAILED) return response('task_failed', code, fields);
      const resultType = type ?? data.type;
      if (status !== STATE.SOLVED || !types.has(resultType)) return response('invalid_response', code);
      const image = resultType === TASK_TYPES.IMAGE_TEXT;
      const value = image ? data.result?.text : data.result?.token;
      // Форма ответа верная, а решения в ней нет: это отказ сервиса, а не ошибка протокола.
      if (typeof value !== 'string' || !value.trim()) return response('empty_solution', code, fields);
      return response(null, code, { ...fields, ...(image ? { text: value } : { token: value }) });
    } catch (error) {
      const timeout = controller.signal.aborted || error.name === 'AbortError';
      return response(timeout ? 'timeout' : 'network', code);
    } finally {
      clearTimeout(timer);
      if (code >= HTTP_STATUS.BAD_REQUEST) {
        Promise.resolve().then(() => log?.({ event: STATE.FAILED, taskId: id, elapsedMs: now() - started })).catch(() => {});
      }
    }
  }

  return {
    async createTask(type, inputData) {
      return types.has(type) ? request(TASK_PATH, null, type, inputData) : response('unsupported');
    },
    async getTask(id, type = known.get(id)) {
      return validId(id) ? request(TASK_PATH + '/' + id, id, type) : response('invalid_id');
    },
    health: () => request(HEALTH_PATH),
  };
}
