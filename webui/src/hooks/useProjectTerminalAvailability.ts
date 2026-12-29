import { useEffect, useState } from "react";
import type { NanobotClient } from "@/lib/nanobot-client";

export function useProjectTerminalAvailability(client: NanobotClient, enabled: boolean) {
  const [availableClient, setAvailableClient] = useState<NanobotClient | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let generation = 0;
    const check = () => {
      const current = ++generation;
      setAvailableClient(null);
      void client.requestMutation<{ available: boolean }>("project.terminal.status", {})
        .then((result) => {
          if (current === generation && result?.available === true) setAvailableClient(client);
        })
        .catch(() => { /* Keep the option hidden until the gateway confirms availability. */ });
    };
    const stop = client.onReady(check);
    if (client.status === "open") check();
    return () => { ++generation; stop(); };
  }, [client, enabled]);

  return enabled && availableClient === client;
}
