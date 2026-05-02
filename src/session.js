/** Сессии и FSM в памяти (без Redis). */

/** @typedef {'MAIN_MENU'|'BOOK_SERVICE'|'BOOK_MASTER'|'BOOK_SLOT'|'BOOK_NAME'|'BOOK_CONFIRM'|'QUESTION'|'CANCEL_PICK'|'CANCEL_CONFIRM'|'RESCHEDULE_PICK'|'RESCHEDULE_SLOT'|'RESCHEDULE_CONFIRM'} BotState */

/** @type {Map<number, { state: BotState, draft: Record<string, unknown> }>} */
const sessions = new Map();

export function getSession(userId) {
  if (!sessions.has(userId)) {
    sessions.set(userId, { state: 'MAIN_MENU', draft: {} });
  }
  return sessions.get(userId);
}

export function setState(userId, state, draftPatch = {}) {
  const s = getSession(userId);
  s.state = state;
  s.draft = { ...s.draft, ...draftPatch };
}

export function patchDraft(userId, draftPatch) {
  const s = getSession(userId);
  s.draft = { ...s.draft, ...draftPatch };
}

export function resetToMenu(userId) {
  sessions.set(userId, { state: 'MAIN_MENU', draft: {} });
}
