import { useState } from "react";

import { AskUserPanel } from "@/components/thread/AskUserPanel";
import { ClientProvider } from "@/providers/ClientProvider";
import { NanobotClient } from "@/lib/nanobot-client";
import { ToastProvider } from "@/components/ui/toast";

export const ASK_USER_CHAT_ID = "ask-user-fixture";
export const ASK_USER_TURN_ID = "turn-fixture-1";
export const ASK_USER_PROMPT_ID = "prompt-fixture-1";

declare global {
  interface Window {
    __askUserResponses?: Array<Record<string, unknown>>;
  }
}

export function AskUserFixture() {
  const [client] = useState(() => {
    const instance = new NanobotClient({ url: "ws://127.0.0.1:8765", reconnect: false });
    instance.askUser.applyLive({
      chat_id: ASK_USER_CHAT_ID,
      revision: 1,
      pending: {
        prompt_id: ASK_USER_PROMPT_ID,
        turn_id: ASK_USER_TURN_ID,
        expires_at_ms: Date.now() + 30 * 60_000,
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "What should the release notes cover?",
            options: [
              { id: "o1", label: "User-facing changes", description: "Keep the notes short and practical.", recommended: true },
              { id: "o2", label: "All changes", description: null, recommended: false },
            ],
          },
          {
            id: "audience",
            header: "Audience",
            question: "Who will read these notes?",
            options: [
              { id: "o1", label: "Maintainers", description: null, recommended: false },
              { id: "o2", label: "End users", description: null, recommended: false },
            ],
          },
        ],
      },
    });
    // Record responses instead of hitting the gateway, then close the prompt
    // the way the server would so the panel unmounts.
    instance.respondAskUser = async (chatId, turnId, promptId, action, answers) => {
      window.__askUserResponses = window.__askUserResponses ?? [];
      window.__askUserResponses.push({ chat_id: chatId, turn_id: turnId, prompt_id: promptId, action, answers: answers ?? null });
      instance.askUser.applyLive({
        chat_id: chatId,
        revision: 2,
        pending: null,
        closed_prompt_id: promptId,
        outcome: action === "dismiss" ? "dismissed" : "answered",
      });
      return { accepted: true, prompt_id: promptId, outcome: action === "dismiss" ? "dismissed" : "answered" };
    };
    return instance;
  });

  return (
    <ClientProvider client={client} token="fixture">
      <main className="mx-auto w-full max-w-5xl px-4 pt-6">
        <ToastProvider scopeKey={ASK_USER_CHAT_ID}>
          <AskUserPanel chatId={ASK_USER_CHAT_ID} active />
        </ToastProvider>
      </main>
    </ClientProvider>
  );
}
