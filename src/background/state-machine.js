import { STATE as S } from '../shared/constants.js';

export const TRANSITIONS = Object.freeze({
  [S.IDLE]: [S.DETECTED],
  [S.DETECTED]: [S.QUEUED, S.FAILED, S.ABANDONED],
  [S.QUEUED]: [S.SUBMITTED, S.FAILED, S.UNKNOWN, S.ABANDONED],
  [S.SUBMITTED]: [S.POLLING, S.FAILED, S.UNKNOWN, S.ABANDONED],
  [S.POLLING]: [S.TOKEN_READY, S.FAILED, S.UNKNOWN, S.ABANDONED],
  [S.TOKEN_READY]: [S.INJECTED, S.INJECTED_WITH_ERROR, S.EXPIRED, S.FAILED, S.ABANDONED],
  [S.INJECTED]: [S.PAGE_PASSED, S.SOLVED, S.EXPIRED, S.FAILED, S.ABANDONED],
  [S.INJECTED_WITH_ERROR]: [S.EXPIRED, S.FAILED, S.ABANDONED],
  [S.EXPIRED]: [S.QUEUED, S.FAILED, S.ABANDONED],
  // Конечное, но не бесспорное: страница догрузилась, а потом показала ту же капчу (SPEC §7.5).
  [S.PAGE_PASSED]: [S.FAILED],
  [S.SOLVED]: [], [S.FAILED]: [], [S.UNKNOWN]: [], [S.ABANDONED]: [],
});
Object.values(TRANSITIONS).forEach(Object.freeze);
const TERMINAL = new Set([S.PAGE_PASSED, S.SOLVED, S.FAILED, S.UNKNOWN, S.ABANDONED]);

export function canTransition(from, to) {
  return Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to);
}

export function isTerminal(state) {
  return TERMINAL.has(state);
}

// attempts включает первую отправку. Недопустимое событие ничего не меняет.
export function nextState(current, event) {
  const to = typeof event === 'string' ? event : event.to;
  if (!canTransition(current, to)) return current;
  if (current === S.EXPIRED && to === S.QUEUED &&
      !(event.attempts >= 1 && event.attempts < event.max_attempts)) return current;
  return to;
}
