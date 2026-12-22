import type { AskUserAnswer, AskUserPending, AskUserState } from "../../../packages/client-events/ask-user";

export interface AskUserDraft {
  answers: Record<string, AskUserAnswer>;
  submitting: boolean;
  error: string | null;
}

export interface AskUserSnapshot {
  state: AskUserState | null;
  draft: AskUserDraft;
}

const EMPTY_DRAFT: AskUserDraft = { answers: {}, submitting: false, error: null };

/**
 * Per-client ``ask_user`` state, keyed by chat. Separate from the run
 * ledger: a pending prompt is a human decision, not a transcript entry.
 * Live events are revision-gated; attach snapshots resync unconditionally
 * because they are authoritative for the current connection.
 */
export class AskUserStore {
  private readonly states = new Map<string, AskUserState>();
  private readonly drafts = new Map<string, AskUserDraft>();
  // Cached per-chat snapshots: useSyncExternalStore requires identity-stable
  // reads between store mutations.
  private readonly snapshots = new Map<string, AskUserSnapshot>();
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot(chatId: string): AskUserSnapshot {
    let snapshot = this.snapshots.get(chatId);
    if (!snapshot) {
      snapshot = {
        state: this.states.get(chatId) ?? null,
        draft: this.drafts.get(chatId) ?? EMPTY_DRAFT,
      };
      this.snapshots.set(chatId, snapshot);
    }
    return snapshot;
  }

  private rebuild(chatId: string): void {
    this.snapshots.set(chatId, {
      state: this.states.get(chatId) ?? null,
      draft: this.drafts.get(chatId) ?? EMPTY_DRAFT,
    });
  }

  getPending(chatId: string): AskUserPending | null {
    return this.states.get(chatId)?.pending ?? null;
  }

  /** Apply a live ``ask_user_state`` event; stale revisions are ignored. */
  applyLive(state: AskUserState): boolean {
    const current = this.states.get(state.chat_id);
    if (current && state.revision <= current.revision) return false;
    this.apply(state);
    return true;
  }

  /** Apply an attach snapshot; always authoritative for this connection. */
  applyAttach(state: AskUserState): void {
    this.apply(state);
  }

  private apply(state: AskUserState): void {
    const previous = this.states.get(state.chat_id);
    const previousPromptId = previous?.pending?.prompt_id;
    this.states.set(state.chat_id, state);
    if (state.pending?.prompt_id !== previousPromptId) {
      // A new prompt starts with a fresh draft; a closed prompt drops its
      // draft so no unsubmitted edit can leak into the next question set.
      this.drafts.delete(state.chat_id);
    }
    this.rebuild(state.chat_id);
    this.emit();
  }

  setAnswer(chatId: string, answer: AskUserAnswer): void {
    const pending = this.getPending(chatId);
    if (!pending || !pending.questions.some((question) => question.id === answer.id)) return;
    const draft = this.drafts.get(chatId) ?? { ...EMPTY_DRAFT, answers: {} };
    this.drafts.set(chatId, { ...draft, answers: { ...draft.answers, [answer.id]: answer }, error: null });
    this.rebuild(chatId);
    this.emit();
  }

  setSubmitting(chatId: string, submitting: boolean): void {
    const draft = this.drafts.get(chatId) ?? { ...EMPTY_DRAFT, answers: {} };
    this.drafts.set(chatId, { ...draft, submitting, error: submitting ? null : draft.error });
    this.rebuild(chatId);
    this.emit();
  }

  setError(chatId: string, error: string | null): void {
    const draft = this.drafts.get(chatId) ?? { ...EMPTY_DRAFT, answers: {} };
    this.drafts.set(chatId, { ...draft, error });
    this.rebuild(chatId);
    this.emit();
  }

  /** Clear all state (logout, host change, invalidation). */
  clear(): void {
    if (this.states.size === 0 && this.drafts.size === 0) return;
    this.states.clear();
    this.drafts.clear();
    this.snapshots.clear();
    this.emit();
  }
}
