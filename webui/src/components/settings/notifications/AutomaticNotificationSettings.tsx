import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import type { NanobotClient } from "@/lib/nanobot-client";

type Policy = { automatic: boolean | null };

export function AutomaticNotificationSettings({ client, legacyAutomatic }: {
  client?: NanobotClient;
  legacyAutomatic: boolean;
}) {
  const { t } = useTranslation();
  const beginAttempt = useToastAttempt(client);
  const legacyDescriptionId = useId();
  const [policy, setPolicy] = useState<{ client: NanobotClient; value: Policy }>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const current = policy?.client === client ? policy?.value : undefined;
  const legacyLiveOnly = current?.automatic === null && legacyAutomatic;
  const enabled = current?.automatic ?? legacyLiveOnly;

  useEffect(() => {
    if (!client) return;
    const attempt = beginAttempt();
    let cancelled = false;
    setBusy(true);
    void client.requestMutation<Policy>("notifications.policy", {}).then((value) => {
      if (!cancelled) setPolicy({ client, value });
    }).catch(() => {
      if (!cancelled) attempt.show?.({
        tone: "error", message: t("settings.notifications.policyFailed"),
        action: { label: t("settings.notifications.retry"), run: () => setRetry((count) => count + 1) },
      });
    }).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [beginAttempt, client, retry, t]);

  async function update(automatic: boolean) {
    if (!client) return;
    const attempt = beginAttempt();
    setBusy(true);
    try {
      const value = await client.requestMutation<Policy>("notifications.policy", { automatic });
      if (attempt.current()) setPolicy({ client, value });
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.policyFailed") });
    } finally {
      if (attempt.current()) setBusy(false);
    }
  }

  return (
    <SettingsRow targetId="notifications:automatic" title={t("settings.notifications.automatic")}
      description={t(legacyLiveOnly ? "settings.notifications.legacyAutomaticHelp" : "settings.notifications.automaticHelp")}>
      {legacyLiveOnly && <span id={legacyDescriptionId} className="me-3 text-sm text-muted-foreground">
        {t("settings.notifications.legacyAutomatic")}
      </span>}
      <ToggleButton checked={enabled} disabled={!current || busy}
        onChange={(value) => void update(value)} ariaLabel={t("settings.notifications.automatic")}
        aria-describedby={legacyLiveOnly ? legacyDescriptionId : undefined}
        label={t(enabled ? "settings.values.on" : "settings.values.off")} />
    </SettingsRow>
  );
}
