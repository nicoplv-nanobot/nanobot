import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import type { NanobotClient } from "@/lib/nanobot-client";
import {
  fetchWebPushStatus, sendWebPushTest, setWebPushPreviews, subscribeWebPush, unsubscribeWebPush,
} from "@/lib/webpush";

export function WebPushSettings({ client }: { client: NanobotClient }) {
  const { t } = useTranslation();
  const [enrolled, setEnrolled] = useState(false);
  const [previews, setPreviewsState] = useState(true);
  const [busy, setBusy] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!("PushManager" in window) || !("serviceWorker" in navigator)) {
        if (!cancelled) setUnsupported(true);
        return;
      }
      const status = await fetchWebPushStatus(client);
      if (cancelled || !status) return;
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (!cancelled) setEnrolled(Boolean(subscription));
    })();
    return () => { cancelled = true; };
  }, [client]);

  const enable = async () => {
    setBusy(true);
    try {
      if (typeof Notification !== "undefined" && Notification.permission !== "granted") {
        if (await Notification.requestPermission() !== "granted") return;
      }
      const subscription = await subscribeWebPush(client, previews);
      setEnrolled(Boolean(subscription));
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      await unsubscribeWebPush(client);
      setEnrolled(false);
    } finally {
      setBusy(false);
    }
  };

  const togglePreviews = async (value: boolean) => {
    setPreviewsState(value);
    try {
      await setWebPushPreviews(client, value);
    } catch {
      setPreviewsState(!value);
    }
  };

  return (
    <>
      <SettingsRow
        targetId="notifications:webpush"
        title={t("settings.notifications.webpush.title")}
        description={t("settings.notifications.webpush.help")}
      >
        {unsupported ? (
          <span className="text-sm text-muted-foreground">{t("settings.notifications.webpush.unsupported")}</span>
        ) : (
          <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void (enrolled ? disable() : enable())}>
            {t(enrolled ? "settings.notifications.webpush.disable" : "settings.notifications.webpush.enable")}
          </Button>
        )}
      </SettingsRow>
      {enrolled && (
        <>
          <SettingsRow
            targetId="notifications:webpush-previews"
            title={t("settings.notifications.webpush.previews")}
            description={t("settings.notifications.webpush.previewsHelp")}
          >
            <ToggleButton
              checked={previews}
              onChange={(value) => void togglePreviews(value)}
              ariaLabel={t("settings.notifications.webpush.previews")}
              label={t(previews ? "settings.values.on" : "settings.values.off")}
            />
          </SettingsRow>
          <SettingsRow
            targetId="notifications:webpush-test"
            title={t("settings.notifications.webpush.test")}
            description={t("settings.notifications.webpush.enrolled")}
          >
            <Button type="button" variant="secondary" size="sm" disabled={busy}
              onClick={() => void sendWebPushTest(client)}>
              {t("settings.notifications.webpush.test")}
            </Button>
          </SettingsRow>
        </>
      )}
    </>
  );
}
