import { useEffect, useMemo, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";

export function useProjectTerminalAvailability(client: NanobotClient, sessionKey: string | null, projectPath?: string) {
  // Refresh if the active chat's project changes, but let the gateway decide eligibility.
  const scope = useMemo(() => sessionKey ? { sessionKey, projectPath } : null, [sessionKey, projectPath]);
  const [eligible, setEligible] = useState<{ client: NanobotClient; scope: NonNullable<typeof scope> } | null>(null);

  useEffect(() => {
    if (!scope) return;
    let generation = 0;
    const check = () => {
      const current = ++generation;
      setEligible(null);
      void client.requestMutation<{ available: boolean }>("project.terminal.status", { session_key: scope.sessionKey })
        .then((result) => {
          if (current === generation && result?.available === true) setEligible({ client, scope });
        })
        .catch(() => { /* Keep the option hidden until the gateway confirms eligibility. */ });
    };
    const stop = client.onReady(check);
    if (client.status === "open") check();
    return () => { ++generation; stop(); };
  }, [client, scope]);

  return eligible?.client === client && eligible.scope === scope;
}
