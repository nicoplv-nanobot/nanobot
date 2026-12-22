import { useSyncExternalStore } from "react";
import type { AskUserSnapshot } from "@/lib/ask-user-store";
import { useClient } from "@/providers/ClientProvider";

const EMPTY_SNAPSHOT: AskUserSnapshot = { state: null, draft: { answers: {}, submitting: false, error: null } };

export function useAskUser(chatId: string | null | undefined): AskUserSnapshot {
  const { client } = useClient();
  // Some clients (test doubles, older hosts) carry no ask_user store; treat
  // that as "no prompt" rather than crashing the thread.
  const store = client.askUser;
  const subscribe = store ? store.subscribe : () => () => {};
  const getSnapshot = store ? () => store.getSnapshot(chatId ?? "") : () => EMPTY_SNAPSHOT;
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOT);
}
