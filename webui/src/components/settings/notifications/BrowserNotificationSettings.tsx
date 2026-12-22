import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { m, useAnimationControls } from "motion/react";
import { LoadingRing } from "@/components/ui/loading-ring";
import { useTranslation } from "react-i18next";
import { BellRing } from "@/icons";
import { SettingsRow } from "@/components/settings/shared/SettingsControls";
import { ToggleButton } from "@/components/ui/toggle-button";
import { Button } from "@/components/ui/button";
import { AnimatedPresencePanel, BlurMorph, useMotionAllowed } from "@/components/ui/motion-primitives";
import { HoverHint } from "@/components/ui/tooltip";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { enableBrowserNotifications, lastNotificationProblem, NOTIFICATION_STATUS_EVENT, notificationProblem, notificationWorkerProblem, showBrowserNotification, type NotificationResult } from "@/lib/browser-notifications";
import type { LocalPreferences } from "@/lib/local-preferences";

export function BrowserNotificationSettings({ localPrefs, onChangeLocalPrefs }: {
  localPrefs: LocalPreferences;
  onChangeLocalPrefs: Dispatch<SetStateAction<LocalPreferences>>;
}) {
  const { t } = useTranslation();
  const motionAllowed = useMotionAllowed();
  const bellControls = useAnimationControls();
  const beginStatus = useToastAttempt(null);
  const beginAction = useToastAttempt(null);
  const [problem, setProblem] = useState(notificationProblem);
  const [workerProblem, setWorkerProblem] = useState<"workerUnavailable" | null>(null);
  const [feedback, setFeedback] = useState<NotificationResult | null>(lastNotificationProblem);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [ringCount, setRingCount] = useState(0);
  const operation = useRef(0);
  const workerCheck = useRef(0);
  const refreshRef = useRef(() => {});

  useEffect(() => {
    const refresh = () => {
      const next = notificationProblem();
      setProblem(next);
      const id = ++workerCheck.current;
      setChecking(!next);
      if (!next) {
        void notificationWorkerProblem().then((value) => {
          if (id === workerCheck.current) {
            setWorkerProblem(value);
            setChecking(false);
          }
        });
      }
    };
    refreshRef.current = refresh;
    const deliveryStatus = () => { setFeedback(lastNotificationProblem()); refresh(); };
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(NOTIFICATION_STATUS_EVENT, deliveryStatus);
    document.addEventListener("visibilitychange", refresh);
    navigator.serviceWorker?.addEventListener("controllerchange", refresh);
    return () => {
      workerCheck.current++;
      window.removeEventListener("focus", refresh);
      window.removeEventListener(NOTIFICATION_STATUS_EVENT, deliveryStatus);
      document.removeEventListener("visibilitychange", refresh);
      navigator.serviceWorker?.removeEventListener("controllerchange", refresh);
    };
  }, []);
  useEffect(() => () => { operation.current++; }, []);

  const granted = typeof Notification !== "undefined" && Notification.permission === "granted";
  const enabled = localPrefs.browserNotifications && granted;
  const revoked = feedback === "revoked" && typeof Notification !== "undefined" && !granted;
  const detail = revoked ? "revoked" : problem || workerProblem;
  useEffect(() => {
    if (busy || checking) return;
    const attempt = beginStatus();
    if (detail) attempt.show?.({
      tone: "error",
      message: t(`settings.notifications.${detail}`),
      action: { label: t("settings.notifications.retry"), run: () => { setFeedback(null); refreshRef.current(); } },
    });
  }, [beginStatus, busy, checking, detail, t]);

  async function toggle(value: boolean) {
    const id = ++operation.current;
    const attempt = beginAction();
    setFeedback(null);
    if (!value) {
      onChangeLocalPrefs((previous) => ({ ...previous, browserNotifications: false, notificationLegacyAutomatic: false }));
      return;
    }
    setBusy(true);
    const result = await enableBrowserNotifications();
    if (id !== operation.current) return;
    setBusy(false);
    setProblem(notificationProblem());
    setWorkerProblem(result === "workerUnavailable" ? result : null);
    setFeedback(result);
    if (!result) {
      onChangeLocalPrefs((previous) => ({ ...previous, browserNotifications: true }));
    } else if (result !== "workerUnavailable" && !notificationProblem()) {
      attempt.show?.({ tone: "error", message: t(`settings.notifications.${result}`) });
    }
  }
  useEffect(() => {
    if (busy || ringCount === 0 || !motionAllowed) return;
    void bellControls.start({
      rotate: [0, -16, 16, -12, 12, -6, 6, 0],
      transition: { duration: 0.55, ease: "easeInOut" },
    });
  }, [bellControls, busy, motionAllowed, ringCount]);

  async function test() {
    const id = ++operation.current;
    const attempt = beginAction();
    setBusy(true);
    const result = await showBrowserNotification(t("settings.notifications.testBody"), {
      key: `test:${crypto.randomUUID()}`, url: `${window.location.origin}/#/settings?section=notifications`, test: true,
    });
    if (id !== operation.current) return;
    setBusy(false);
    setRingCount((count) => count + 1);
    setProblem(notificationProblem());
    setFeedback(lastNotificationProblem() ?? result);
    attempt.show?.({
      tone: result === "submitted" ? "success" : "error",
      message: t(`settings.notifications.${result === "skipped" ? "displayFailed" : result}`),
    });
  }
  return <div>
    <SettingsRow targetId="notifications:browser" title={t("settings.rows.browserNotifications")}
      description={t("settings.help.browserNotifications")}>
      <>
        <AnimatedPresencePanel open={enabled} className="inline-flex items-center">
          <HoverHint content={t("settings.notifications.test")}>
            <Button type="button" variant="ghost" size="icon" aria-label={t("settings.notifications.test")}
              className="-my-1 me-3 h-11 w-11 shrink-0 text-muted-foreground sm:my-0 sm:h-9 sm:w-9"
              disabled={busy || checking || !!problem || !!workerProblem} onClick={() => void test()}>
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
        <ToggleButton checked={enabled} disabled={busy || (!!problem && !localPrefs.browserNotifications)}
          onChange={(value) => void toggle(value)}
          ariaLabel={t("settings.rows.browserNotifications")}
          label={t(enabled ? "settings.values.on" : "settings.values.off")} />
      </>
    </SettingsRow>
  </div>;
}
