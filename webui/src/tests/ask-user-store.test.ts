import { describe, expect, it } from "vitest";

import {
  decodeAskUserState,
  validateAskUserAnswers,
  type AskUserPending,
  type AskUserState,
} from "../../../packages/client-events/ask-user";
import { AskUserStore } from "@/lib/ask-user-store";

const PENDING: AskUserPending = {
  prompt_id: "prompt-1",
  turn_id: "turn-1",
  expires_at_ms: Date.now() + 30 * 60_000,
  questions: [
    {
      id: "scope",
      header: "Scope",
      question: "What should the notes cover?",
      options: [
        { id: "o1", label: "User-facing", description: null, recommended: true },
        { id: "o2", label: "All", description: null, recommended: false },
      ],
    },
    {
      id: "audience",
      header: "Audience",
      question: "Who reads it?",
      options: [
        { id: "o1", label: "Maintainers", description: null, recommended: false },
        { id: "o2", label: "End users", description: null, recommended: false },
      ],
    },
  ],
};

function state(revision: number, pending: AskUserPending | null = PENDING): AskUserState {
  return { chat_id: "chat-1", revision, pending };
}

describe("decodeAskUserState", () => {
  it("accepts a well-formed pending payload", () => {
    expect(decodeAskUserState(state(1))).toEqual(state(1));
  });

  it("accepts a closed payload", () => {
    expect(decodeAskUserState({ chat_id: "chat-1", revision: 2, pending: null, closed_prompt_id: "prompt-1", outcome: "answered" })).toEqual({
      chat_id: "chat-1", revision: 2, pending: null, closed_prompt_id: "prompt-1", outcome: "answered",
    });
  });

  it("rejects malformed shapes", () => {
    expect(decodeAskUserState(null)).toBeNull();
    expect(decodeAskUserState("nope")).toBeNull();
    expect(decodeAskUserState({ chat_id: "chat-1", revision: "1", pending: null })).toBeNull();
    expect(decodeAskUserState({ chat_id: "chat-1", revision: 1, pending: { prompt_id: "p" } })).toBeNull();
    expect(decodeAskUserState({ chat_id: "", revision: 1, pending: null })).toBeNull();
    expect(decodeAskUserState({ chat_id: "chat-1", revision: 1, pending: { ...PENDING, questions: [] } })).toBeNull();
    expect(decodeAskUserState({ chat_id: "chat-1", revision: 1, pending: { ...PENDING, questions: [{ id: "q", header: "h", question: "?", options: [{ id: "x", label: "L", description: null, recommended: "yes" }] }] } })).toBeNull();
    expect(decodeAskUserState({ chat_id: "chat-1", revision: 1, pending: { ...PENDING, questions: [{ id: "q", header: "h", question: "?", options: [] }] } })).toBeNull();
  });
});

describe("validateAskUserAnswers", () => {
  it("accepts one answer per question", () => {
    expect(validateAskUserAnswers(PENDING, [
      { id: "scope", option_id: "o1" },
      { id: "audience", text: "Maintainers" },
    ])).toEqual({ ok: true });
  });

  it("rejects unknown option ids, missing questions, and blank text", () => {
    expect(validateAskUserAnswers(PENDING, [
      { id: "scope", option_id: "o9" },
      { id: "audience", text: "Maintainers" },
    ])).toMatchObject({ ok: false });
    expect(validateAskUserAnswers(PENDING, [{ id: "scope", option_id: "o1" }])).toMatchObject({ ok: false });
    expect(validateAskUserAnswers(PENDING, [
      { id: "scope", option_id: "o1" },
      { id: "audience", text: "   " },
    ])).toMatchObject({ ok: false });
    expect(validateAskUserAnswers(PENDING, [
      { id: "scope", option_id: "o1" },
      { id: "scope", option_id: "o2" },
    ])).toMatchObject({ ok: false });
    expect(validateAskUserAnswers(PENDING, [
      { id: "scope", option_id: "o1" },
      { id: "audience", text: "Maintainers" },
      { id: "extra", text: "nope" },
    ])).toMatchObject({ ok: false });
  });

  it("accepts free text for an option question (the Something else row)", () => {
    expect(validateAskUserAnswers(PENDING, [
      { id: "scope", text: "Just the highlights." },
      { id: "audience", option_id: "o1" },
    ])).toEqual({ ok: true });
  });
});

describe("AskUserStore", () => {
  it("applies live updates only when the revision advances", () => {
    const store = new AskUserStore();
    store.applyLive(state(2));
    expect(store.getSnapshot("chat-1").state?.revision).toBe(2);

    store.applyLive(state(2, null));
    expect(store.getSnapshot("chat-1").state?.pending).not.toBeNull();

    store.applyLive(state(1, null));
    expect(store.getSnapshot("chat-1").state?.revision).toBe(2);
  });

  it("treats attach snapshots as authoritative, even at a lower revision", () => {
    const store = new AskUserStore();
    store.applyLive(state(5));
    store.applyAttach(state(2, null));
    expect(store.getSnapshot("chat-1").state?.revision).toBe(2);
    expect(store.getSnapshot("chat-1").state?.pending).toBeNull();
  });

  it("keys snapshots per chat", () => {
    const store = new AskUserStore();
    store.applyLive(state(1));
    expect(store.getSnapshot("other").state).toBeNull();
    expect(store.getSnapshot("chat-1").state).not.toBeNull();
  });

  it("tracks drafts, submitting, and errors per chat", () => {
    const store = new AskUserStore();
    store.applyLive(state(1));
    store.setAnswer("chat-1", { id: "scope", option_id: "o2" });
    store.setSubmitting("chat-1", true);
    store.setError("chat-1", "askUser.answerRequired");
    const snapshot = store.getSnapshot("chat-1");
    expect(snapshot.draft.answers).toEqual({ scope: { id: "scope", option_id: "o2" } });
    expect(snapshot.draft.submitting).toBe(true);
    expect(snapshot.draft.error).toBe("askUser.answerRequired");

    // Closing the prompt drops its draft so no unsubmitted edit leaks onward.
    store.applyLive(state(2, null));
    expect(store.getSnapshot("chat-1").draft).toEqual({ answers: {}, submitting: false, error: null });
    expect(store.getSnapshot("other").draft.answers).toEqual({});
  });

  it("notifies subscribers on changes and stops on unsubscribe", () => {
    const store = new AskUserStore();
    store.applyLive(state(1));
    let calls = 0;
    const unsubscribe = store.subscribe(() => { calls += 1; });
    store.setAnswer("chat-1", { id: "scope", option_id: "o1" });
    expect(calls).toBe(1);
    unsubscribe();
    store.setAnswer("chat-1", { id: "scope", option_id: "o2" });
    expect(calls).toBe(1);
  });

  it("drops malformed live payloads at the decode boundary", () => {
    const store = new AskUserStore();
    const decoded = decodeAskUserState({ chat_id: "chat-1", revision: "bad", pending: null });
    expect(decoded).toBeNull();
    if (decoded) store.applyLive(decoded);
    expect(store.getSnapshot("chat-1").state).toBeNull();
  });
});
