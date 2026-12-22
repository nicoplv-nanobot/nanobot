// Wire types and bounded decoding for the ``ask_user`` prompt. Kept
// independent of React so the gateway contract can be tested in isolation.

export interface AskUserOption {
  id: string;
  label: string;
  description: string | null;
  recommended: boolean;
}

export interface AskUserQuestion {
  id: string;
  header: string | null;
  question: string;
  options: AskUserOption[];
}

export interface AskUserPending {
  prompt_id: string;
  turn_id: string;
  expires_at_ms: number;
  questions: AskUserQuestion[];
}

export interface AskUserState {
  chat_id: string;
  revision: number;
  pending: AskUserPending | null;
  closed_prompt_id?: string;
  outcome?: "answered" | "dismissed" | "timed_out" | "cancelled";
}

export type AskUserAnswer =
  | { id: string; option_id: string }
  | { id: string; text: string };

const MAX_QUESTIONS = 3;
const MAX_OPTIONS = 4;
const MAX_ANSWER_TEXT_CHARS = 2000;
const QUESTION_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function decodeOption(raw: unknown): AskUserOption | null {
  if (!isRecord(raw)) return null;
  if (!isBoundedText(raw.label, 100)) return null;
  if (raw.description !== null && raw.description !== undefined && !isBoundedText(raw.description, 300)) return null;
  if (raw.recommended !== undefined && typeof raw.recommended !== "boolean") return null;
  if (typeof raw.id !== "string" || !/^o[1-9][0-9]*$/.test(raw.id)) return null;
  return {
    id: raw.id,
    label: raw.label,
    description: typeof raw.description === "string" ? raw.description : null,
    recommended: raw.recommended === true,
  };
}

function decodeQuestion(raw: unknown): AskUserQuestion | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !QUESTION_ID_RE.test(raw.id)) return null;
  if (!isBoundedText(raw.question, 500)) return null;
  if (raw.header !== null && raw.header !== undefined && !isBoundedText(raw.header, 40)) return null;
  const options: AskUserOption[] = [];
  if (raw.options !== undefined && raw.options !== null) {
    if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > MAX_OPTIONS) return null;
    const seenLabels = new Set<string>();
    let recommended = 0;
    for (const rawOption of raw.options) {
      const option = decodeOption(rawOption);
      if (!option) return null;
      const key = option.label.trim().toLowerCase();
      if (seenLabels.has(key)) return null;
      seenLabels.add(key);
      if (option.recommended) recommended += 1;
      options.push(option);
    }
    if (recommended > 1) return null;
  }
  return {
    id: raw.id,
    header: typeof raw.header === "string" ? raw.header : null,
    question: raw.question,
    options,
  };
}

function decodePending(raw: unknown): AskUserPending | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.prompt_id !== "string" || !raw.prompt_id) return null;
  if (typeof raw.turn_id !== "string" || !raw.turn_id) return null;
  if (typeof raw.expires_at_ms !== "number" || !Number.isFinite(raw.expires_at_ms)) return null;
  if (!Array.isArray(raw.questions) || raw.questions.length < 1 || raw.questions.length > MAX_QUESTIONS) return null;
  const questions: AskUserQuestion[] = [];
  const seen = new Set<string>();
  for (const rawQuestion of raw.questions) {
    const question = decodeQuestion(rawQuestion);
    if (!question || seen.has(question.id)) return null;
    seen.add(question.id);
    questions.push(question);
  }
  return { prompt_id: raw.prompt_id, turn_id: raw.turn_id, expires_at_ms: raw.expires_at_ms, questions };
}

const OUTCOMES = new Set(["answered", "dismissed", "timed_out", "cancelled"]);

/** Decode an ``ask_user_state`` payload; returns null for anything malformed. */
export function decodeAskUserState(raw: unknown): AskUserState | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.chat_id !== "string" || !raw.chat_id) return null;
  if (typeof raw.revision !== "number" || !Number.isInteger(raw.revision) || raw.revision < 0) return null;
  let pending: AskUserPending | null = null;
  if (raw.pending !== null && raw.pending !== undefined) {
    pending = decodePending(raw.pending);
    if (!pending) return null;
  }
  const state: AskUserState = { chat_id: raw.chat_id, revision: raw.revision, pending };
  if (typeof raw.closed_prompt_id === "string" && raw.closed_prompt_id) state.closed_prompt_id = raw.closed_prompt_id;
  if (typeof raw.outcome === "string" && OUTCOMES.has(raw.outcome)) {
    state.outcome = raw.outcome as AskUserState["outcome"];
  }
  return state;
}

/** Validate a draft before submission: exactly one answer per question. */
export function validateAskUserAnswers(
  pending: AskUserPending,
  answers: AskUserAnswer[],
): { ok: true } | { ok: false; fieldError: string } {
  if (answers.length !== pending.questions.length) {
    return { ok: false, fieldError: "answer_count" };
  }
  const seen = new Set<string>();
  for (const answer of answers) {
    const question = pending.questions.find((candidate) => candidate.id === answer.id);
    if (!question || seen.has(answer.id)) return { ok: false, fieldError: `answer_${answer.id}` };
    seen.add(answer.id);
    if ("option_id" in answer) {
      if (!question.options.some((option) => option.id === answer.option_id)) {
        return { ok: false, fieldError: `answer_${answer.id}` };
      }
    } else if (!isBoundedText(answer.text, MAX_ANSWER_TEXT_CHARS)) {
      return { ok: false, fieldError: `answer_${answer.id}` };
    }
  }
  return { ok: true };
}
