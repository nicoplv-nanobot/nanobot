import type { Dispatch, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { SettingsGroup, SettingsRow, SettingsSectionTitle } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { LocalPreferences } from "@/lib/local-preferences";
import { BrowserNotificationSettings } from "./BrowserNotificationSettings";
import { AutomaticNotificationSettings } from "./AutomaticNotificationSettings";
import { useWebPushSettings, WebPushSettings } from "./WebPushSettings";
import type { NanobotClient } from "@/lib/nanobot-client";

export function NotificationSettings({ localPrefs, onChangeLocalPrefs, client }: {
  localPrefs: LocalPreferences;
  onChangeLocalPrefs: Dispatch<SetStateAction<LocalPreferences>>;
  client?: NanobotClient;
}) {
  const { t } = useTranslation();
  const push = useWebPushSettings(client, localPrefs, onChangeLocalPrefs);
  return (
    <div className="settings-stack">
      <section>
        <SettingsSectionTitle>{t("settings.notifications.when")}</SettingsSectionTitle>
        <SettingsGroup>
          <AutomaticNotificationSettings client={client} legacyAutomatic={localPrefs.notificationLegacyAutomatic} />
        </SettingsGroup>
      </section>
      <section>
        <SettingsSectionTitle>{t("settings.notifications.delivery")}</SettingsSectionTitle>
        <SettingsGroup>
          <BrowserNotificationSettings localPrefs={localPrefs} onChangeLocalPrefs={onChangeLocalPrefs} />
          <WebPushSettings push={push} available={!!client} />
        </SettingsGroup>
      </section>
      <section>
        <SettingsSectionTitle>{t("settings.notifications.preferences")}</SettingsSectionTitle>
        <SettingsGroup>
          <SettingsRow targetId="notifications:reply-preview" title={t("settings.rows.notificationReplyPreview")}
            description={t("settings.help.notificationReplyPreview")}>
            <ToggleButton checked={localPrefs.notificationReplyPreview} disabled={push.busy || push.isPending}
              onChange={(value) => void push.togglePreviews(value)} ariaLabel={t("settings.rows.notificationReplyPreview")}
              label={t(localPrefs.notificationReplyPreview ? "settings.values.on" : "settings.values.off")} />
          </SettingsRow>
          <SettingsRow targetId="notifications:sound" title={t("settings.rows.notificationSound")} description={t("settings.help.notificationSound")}>
            <ToggleButton checked={localPrefs.notificationSound}
              onChange={(notificationSound) => onChangeLocalPrefs((previous) => ({ ...previous, notificationSound }))}
              ariaLabel={t("settings.rows.notificationSound")}
              label={t(localPrefs.notificationSound ? "settings.values.on" : "settings.values.off")} />
          </SettingsRow>
        </SettingsGroup>
      </section>
    </div>
  );
}
