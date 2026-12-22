import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { NotificationAckStatus } from "../../../packages/client-events/notifications";
import { useToast } from "@/components/ui/toast";
import i18n, { currentLocale } from "@/i18n";
import {
  browserNotificationAvailable, notificationTarget, openNotificationTarget, reconcileNotificationPermission,
  submitBrowserOffer, NOTIFICATION_STATUS_EVENT,
} from "@/lib/browser-notifications";
import { LOCAL_PREFS_CHANGED_EVENT, readLocalPreferences } from "@/lib/local-preferences";
import type { NanobotClient } from "@/lib/nanobot-client";
import { playTurnCompleteSound } from "@/lib/notification-sound";
import { webpushDeviceId } from "@/lib/webpush";

const PRESENCE_HEARTBEAT_MS = 5_000;
type NotificationClient = Pick<NanobotClient,
  "connectionSession" | "onStatus" | "onNotificationOffer" | "sendNotificationPresence" | "sendNotificationAck">;

function browserState() {
  const prefs = readLocalPreferences();
  return {
    browser: prefs.browserNotifications && browserNotificationAvailable(),
    legacy_automatic: prefs.notificationLegacyAutomatic,
    previews: prefs.notificationReplyPreview,
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
  };
}

function deviceId() {
  try { return webpushDeviceId(); }
  catch { return null; } // Storage may be unavailable, including in an embedded host.
}

export function BrowserNotifications({ client, chatId, surfaceVisible = true }: {
  client: NotificationClient;
  chatId: string | null;
  surfaceVisible?: boolean;
}) {
  const showToast = useToast();
  const route = useRef({ chatId, surfaceVisible });
  const receipts = useRef(new Set<string>());

  const sendPresence = useCallback(() => {
    if (!client.connectionSession) return;
    const device_id = deviceId();
    if (device_id) client.sendNotificationPresence({
      device_id, ...browserState(), locale: currentLocale(), chat_id: route.current.chatId,
    });
  }, [client]);

  useLayoutEffect(() => {
    const changed = route.current.chatId !== chatId || route.current.surfaceVisible !== surfaceVisible;
    route.current = { chatId, surfaceVisible };
    if (changed) sendPresence();
  }, [chatId, surfaceVisible, sendPresence]);

  useEffect(() => {
    const unsubscribe = client.onStatus((status) => { if (status === "open") sendPresence(); });
    const heartbeat = window.setInterval(sendPresence, PRESENCE_HEARTBEAT_MS);
    const events = ["focus", "blur", "storage", LOCAL_PREFS_CHANGED_EVENT, NOTIFICATION_STATUS_EVENT];
    for (const event of events) window.addEventListener(event, sendPresence);
    document.addEventListener("visibilitychange", sendPresence);
    navigator.serviceWorker?.addEventListener("controllerchange", sendPresence);
    i18n.on("languageChanged", sendPresence);
    return () => {
      unsubscribe();
      window.clearInterval(heartbeat);
      for (const event of events) window.removeEventListener(event, sendPresence);
      document.removeEventListener("visibilitychange", sendPresence);
      navigator.serviceWorker?.removeEventListener("controllerchange", sendPresence);
      i18n.off("languageChanged", sendPresence);
    };
  }, [client, sendPresence]);

  useEffect(() => {
    let mounted = true;
    const unsubscribe = client.onNotificationOffer((offer, session) => {
      const device_id = deviceId();
      if (!device_id) return;
      const deadline = Math.min(offer.expires_at_ms, offer.ttl_ms === undefined ? Infinity : Date.now() + offer.ttl_ms);
      const target = notificationTarget(offer.url, true);
      const recheck = (): "failed" | "handled" | null => {
        if (!mounted || client.connectionSession !== session || !target || Date.now() >= deadline) return "failed";
        if (receipts.current.has(offer.notice_id)) return "handled";
        const state = browserState();
        if (state.visible && state.focused && route.current.chatId === offer.chat_id) return "handled";
        if (!state.browser || (offer.has_preview && !state.previews)) return "failed";
        if (offer.mode === "in_app" ? !state.visible || !route.current.surfaceVisible : state.visible) return "failed";
        return null;
      };
      const complete = (status: NotificationAckStatus) => {
        if ((status === "in_app" || status === "submitted") && !receipts.current.has(offer.notice_id)) {
          receipts.current.add(offer.notice_id);
          if (receipts.current.size > 256) receipts.current.delete(receipts.current.values().next().value!);
          if (mounted) playTurnCompleteSound();
        }
        if (mounted) client.sendNotificationAck({ device_id, notice_id: offer.notice_id, status }, session);
      };
      const skip = recheck();
      if (skip) return complete(skip);
      if (offer.mode === "browser") {
        void submitBrowserOffer(offer, deadline, recheck).then(complete);
      } else if (showToast && target) {
        showToast({
          tone: "info", message: offer.title, detail: offer.body, dedupeKey: offer.notice_id,
          action: { label: i18n.t("settings.actions.open"), run: () => openNotificationTarget(target) },
        });
        complete("in_app");
      } else complete("failed");
    });
    return () => { mounted = false; unsubscribe(); };
  }, [client, showToast]);

  return null;
}

export function useBrowserNotificationLifecycle() {
  useEffect(() => {
    reconcileNotificationPermission();
    window.addEventListener("focus", reconcileNotificationPermission);
    document.addEventListener("visibilitychange", reconcileNotificationPermission);
    return () => {
      window.removeEventListener("focus", reconcileNotificationPermission);
      document.removeEventListener("visibilitychange", reconcileNotificationPermission);
    };
  }, []);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const navigate = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: string; url?: unknown } | null;
      if (event.source !== navigator.serviceWorker.controller || data?.type !== "nanobot:notification-click" || typeof data.url !== "string") return;
      const target = notificationTarget(data.url);
      if (target) openNotificationTarget(target);
    };
    navigator.serviceWorker.addEventListener("message", navigate);
    return () => navigator.serviceWorker.removeEventListener("message", navigate);
  }, []);
}
