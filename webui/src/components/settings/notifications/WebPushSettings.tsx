import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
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
import type { LocalPreferences } from "@/lib/local-preferences";
import type { NanobotClient } from "@/lib/nanobot-client";
import {
  getWebPushDevice, sendWebPushTest, setWebPushPreviews, subscribeWebPush, unsubscribeWebPush,
} from "@/lib/webpush";

export function useWebPushSettings(
  client: NanobotClient | undefined,
  localPrefs: LocalPreferences,
  onChangeLocalPrefs: Dispatch<SetStateAction<LocalPreferences>>,
) {
  const { t } = useTranslation();
  const [enrollment, setEnrollment] = useState<{ client: NanobotClient; enrolled: boolean }>();
  const [busy, setBusy] = useState(false);
  const [ringCount, setRingCount] = useState(0);
  const [retry, setRetry] = useState(0);
  const beginAttempt = useToastAttempt(client);
  const unsupported = !("PushManager" in window) || !("serviceWorker" in navigator);
  const currentEnrollment = enrollment?.client === client ? enrollment?.enrolled : undefined;
  const isPending = !!client && !unsupported && currentEnrollment === undefined;
  const prefsRef = useRef(localPrefs);
  useEffect(() => { prefsRef.current = localPrefs; }, [localPrefs]);

  useEffect(() => {
    if (!client || unsupported) {
      // A browser without Push support can only have retained the live preview choice.
      if (unsupported && prefsRef.current.notificationPreviewMigration) {
        onChangeLocalPrefs((previous) => previous.notificationPreviewMigration
          ? { ...previous, notificationReplyPreview: previous.notificationPreviewMigration === "on",
            notificationPreviewMigration: undefined }
          : previous);
      }
      return;
    }
    const attempt = beginAttempt();
    let cancelled = false;
    setBusy(true);
    void (async () => {
      try {
        const device = await getWebPushDevice(client);
        if (cancelled) return;
        setEnrollment({ client, enrolled: !!device });
        const prefs = prefsRef.current;
        const migration = prefs.notificationPreviewMigration;
        if (!migration) {
          if (device?.preview_synced === false) await setWebPushPreviews(client, prefs.notificationReplyPreview);
          return;
        }
        // Ignore the old browser preview setting if browser delivery wasn't opted in.
        const previews = migration === "push-only" ? device?.previews === true
          : migration === "on" && device?.previews !== false;
        if (device && (device.preview_synced === false || device.previews !== previews)) {
          await setWebPushPreviews(client, previews);
        }
        if (!cancelled) onChangeLocalPrefs((previous) => previous.notificationPreviewMigration === migration
          ? { ...previous, notificationReplyPreview: previews, notificationPreviewMigration: undefined }
          : previous);
      } catch {
        if (!cancelled) attempt.show?.({
          tone: "error", message: t("settings.notifications.webpush.requestFailed"),
          action: { label: t("settings.notifications.retry"), run: () => setRetry((count) => count + 1) },
        });
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => { cancelled = true; };
  }, [beginAttempt, client, onChangeLocalPrefs, retry, t, unsupported]);

  const updateEnrollment = async (value: boolean) => {
    if (!client) return;
    const attempt = beginAttempt();
    setBusy(true);
    try {
      if (value) {
        const problem = await enableBrowserNotifications();
        if (problem) {
          attempt.show?.({ tone: "error", message: t(`settings.notifications.${problem}`) });
          return;
        }
        await subscribeWebPush(client, prefsRef.current.notificationReplyPreview);
        if (attempt.current()) setEnrollment({ client, enrolled: true });
      } else {
        await unsubscribeWebPush(client);
        if (attempt.current()) setEnrollment({ client, enrolled: false });
      }
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.webpush.requestFailed") });
    } finally {
      if (attempt.current()) setBusy(false);
    }
  };

  const togglePreviews = async (value: boolean) => {
    const save = () => onChangeLocalPrefs((previous) => ({
      ...previous, notificationReplyPreview: value, notificationPreviewMigration: undefined,
    }));
    if (!client || !currentEnrollment) {
      if (!isPending) save();
      return;
    }
    const attempt = beginAttempt();
    setBusy(true);
    try {
      await setWebPushPreviews(client, value);
      if (attempt.current()) save();
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.webpush.requestFailed") });
    } finally {
      if (attempt.current()) setBusy(false);
    }
  };

  const sendTest = async () => {
    if (!client) return;
    const attempt = beginAttempt();
    setBusy(true);
    try {
      if (typeof Notification === "undefined" || Notification.permission !== "granted") {
        attempt.show?.({ tone: "error", message: t("settings.notifications.denied") });
        return;
      }
      await sendWebPushTest(client);
      if (attempt.current()) setRingCount((count) => count + 1);
      attempt.show?.({ tone: "success", message: t("settings.notifications.webpush.testAccepted") });
    } catch {
      attempt.show?.({ tone: "error", message: t("settings.notifications.webpush.requestFailed") });
      const device = await getWebPushDevice(client).catch(() => undefined);
      if (attempt.current() && device === null) setEnrollment({ client, enrolled: false });
    } finally {
      if (attempt.current()) setBusy(false);
    }
  };

  return { enrolled: currentEnrollment === true, unsupported, busy: !!client && !unsupported && busy,
    isPending, ringCount, updateEnrollment, togglePreviews, sendTest };
}

export function WebPushSettings({ push, available }: { push: ReturnType<typeof useWebPushSettings>; available: boolean }) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const bellControls = useAnimationControls();
  const { enrolled, unsupported, busy, isPending, ringCount, updateEnrollment, sendTest } = push;

  useEffect(() => {
    if (busy || ringCount === 0 || !motionAllowed) return;
    void bellControls.start({
      rotate: [0, -16, 16, -12, 12, -6, 6, 0],
      transition: { duration: 0.55, ease: "easeInOut" },
    });
  }, [bellControls, busy, motionAllowed, ringCount]);

  return (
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
            disabled={busy || isPending || !available}
            onChange={(value) => void updateEnrollment(value)}
            ariaLabel={t("settings.notifications.webpush.title")}
            label={t(enrolled ? "settings.values.on" : "settings.values.off")}
          />
        </>
      )}
    </SettingsRow>
  );
}
