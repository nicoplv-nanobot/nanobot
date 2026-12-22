import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { enableBrowserNotifications } from "@/lib/browser-notifications";
import type { NanobotClient } from "@/lib/nanobot-client";
import {
  getWebPushDevice, sendWebPushTest, setWebPushPreviews, subscribeWebPush, unsubscribeWebPush,
} from "@/lib/webpush";

export function WebPushSettings({ client }: { client: NanobotClient }) {
  const { t } = useTranslation();
  const [enrolled, setEnrolled] = useState(false);
  const [previews, setPreviewsState] = useState(true);
  const [busy, setBusy] = useState(false);
  const beginAttempt = useToastAttempt(client);
  const unsupported = !("PushManager" in window) || !("serviceWorker" in navigator);

  useEffect(() => {
    if (unsupported) return;
    let cancelled = false;
    void getWebPushDevice(client).then((device) => {
      if (cancelled) return;
      setEnrolled(Boolean(device));
      setPreviewsState(device?.previews ?? true);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, unsupported]);

  const updateEnrollment = async () => {
    const attempt = beginAttempt();
    setBusy(true);
    try {
      if (enrolled) {
        await unsubscribeWebPush(client);
        setEnrolled(false);
      } else {
        const problem = await enableBrowserNotifications();
        if (problem) {
          attempt.show?.({ tone: "error", message: t(`settings.notifications.${problem}`) });
          return;
        }
        await subscribeWebPush(client, previews);
        setEnrolled(true);
      }
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.webpush.requestFailed") });
    } finally {
      setBusy(false);
    }
  };

  const togglePreviews = async (value: boolean) => {
    const attempt = beginAttempt();
    setBusy(true);
    try {
      await setWebPushPreviews(client, value);
      setPreviewsState(value);
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.webpush.requestFailed") });
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    const attempt = beginAttempt();
    setBusy(true);
    try {
      if (Notification.permission !== "granted") {
        attempt.show?.({ tone: "error", message: t("settings.notifications.denied") });
        return;
      }
      await sendWebPushTest(client);
      attempt.show?.({ tone: "success", message: t("settings.notifications.webpush.testAccepted") });
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.webpush.requestFailed") });
      const device = await getWebPushDevice(client).catch(() => undefined);
      if (attempt.current() && device === null) setEnrolled(false);
    } finally {
      setBusy(false);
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
          <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void updateEnrollment()}>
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
              disabled={busy}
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
              onClick={() => void sendTest()}>
              {t("settings.notifications.webpush.test")}
            </Button>
          </SettingsRow>
        </>
      )}
    </>
  );
}
