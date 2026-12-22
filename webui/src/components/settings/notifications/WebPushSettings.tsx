import { useEffect, useState } from "react";
import { m, useAnimationControls } from "motion/react";
import { useTranslation } from "react-i18next";
import { BellRing } from "@/icons";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { AnimatedPresencePanel, BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { HoverHint } from "@/components/ui/tooltip";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { enableBrowserNotifications } from "@/lib/browser-notifications";
import type { NanobotClient } from "@/lib/nanobot-client";
import {
  getWebPushDevice, sendWebPushTest, setWebPushPreviews, subscribeWebPush, unsubscribeWebPush,
} from "@/lib/webpush";

export function WebPushSettings({ client }: { client: NanobotClient }) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const bellControls = useAnimationControls();
  const [enrolled, setEnrolled] = useState(false);
  const [previews, setPreviewsState] = useState(true);
  const [busy, setBusy] = useState(false);
  const [ringCount, setRingCount] = useState(0);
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

  useEffect(() => {
    if (busy || ringCount === 0 || !motionAllowed) return;
    void bellControls.start({
      rotate: [0, -16, 16, -12, 12, -6, 6, 0],
      transition: { duration: 0.55, ease: "easeInOut" },
    });
  }, [bellControls, busy, motionAllowed, ringCount]);

  const updateEnrollment = async (value: boolean) => {
    const attempt = beginAttempt();
    setBusy(true);
    try {
      if (value) {
        const problem = await enableBrowserNotifications();
        if (problem) {
          attempt.show?.({ tone: "error", message: t(`settings.notifications.${problem}`) });
          return;
        }
        await subscribeWebPush(client, previews);
        setEnrolled(true);
      } else {
        await unsubscribeWebPush(client);
        setEnrolled(false);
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
      setRingCount((count) => count + 1);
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
    <div>
      <SettingsRow
        targetId="notifications:webpush"
        title={t("settings.notifications.webpush.title")}
        description={t("settings.notifications.webpush.help")}
      >
        {unsupported ? (
          <span className="text-sm text-muted-foreground">{t("settings.notifications.webpush.unsupported")}</span>
        ) : (
          <>
            <AnimatedPresencePanel open={enrolled} className="inline-flex items-center">
              <HoverHint content={t("settings.notifications.webpush.test")}>
                <Button type="button" variant="ghost" size="icon" aria-label={t("settings.notifications.webpush.test")}
                  className="-my-1 me-3 h-11 w-11 shrink-0 text-muted-foreground sm:my-0 sm:h-9 sm:w-9"
                  disabled={busy} onClick={() => void sendTest()}>
                  <BlurMorph contentKey={busy ? "busy" : "idle"} variant="icon">
                    {busy ? <LoadingRing className="h-4 w-4" /> : (
                      <m.span animate={bellControls} className="inline-flex origin-top">
                        <BellRing className="h-4 w-4" aria-hidden />
                      </m.span>
                    )}
                  </BlurMorph>
                </Button>
              </HoverHint>
            </AnimatedPresencePanel>
            <ToggleButton
              checked={enrolled}
              disabled={busy}
              onChange={(value) => void updateEnrollment(value)}
              ariaLabel={t("settings.notifications.webpush.title")}
              label={t(enrolled ? "settings.values.on" : "settings.values.off")}
            />
          </>
        )}
      </SettingsRow>
      {enrolled && (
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
      )}
    </div>
  );
}
