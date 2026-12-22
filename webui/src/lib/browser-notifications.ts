import type { NotificationOffer } from "../../../packages/client-events/notifications";
import { readLocalPreferences, writeLocalPreferences } from "./local-preferences";

type NotificationProblem = "insecure" | "unsupported" | "denied" | "revoked" | "dismissed" | "permissionFailed" | "workerUnavailable" | "displayFailed";
export type NotificationResult = "submitted" | "skipped" | NotificationProblem;
const TIMEOUT_MS = 5_000;
export const NOTIFICATION_STATUS_EVENT = "nanobot:notification-status";
export const NOTIFICATION_OPEN_EVENT = "nanobot:notification-open";
let lastProblem: NotificationProblem | null = null;
export function lastNotificationProblem() { return lastProblem; }

export function notificationProblem(): NotificationProblem | null {
  if (!window.isSecureContext) return "insecure";
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "denied";
  if (!("serviceWorker" in navigator)) return "workerUnavailable";
  return null;
}

export function reconcileNotificationPermission(): void {
  const preferences = readLocalPreferences();
  if (!preferences.browserNotifications || (typeof Notification !== "undefined" && Notification.permission === "granted")) return;
  writeLocalPreferences({ ...preferences, browserNotifications: false });
  lastProblem = typeof Notification === "undefined" ? "unsupported" : "revoked";
  window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
}

function bounded<T>(operation: Promise<T>, timeoutMs = TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("Notification timeout")), timeoutMs);
    operation.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });
}

async function activeWorker(timeoutMs = TIMEOUT_MS): Promise<ServiceWorker | null> {
  // navigator.serviceWorker.ready can stay pending forever when registration is blocked.
  const registration = await bounded(navigator.serviceWorker.getRegistration(), timeoutMs);
  return registration?.active ?? null;
}

async function workerRequest(worker: ServiceWorker, message: object, timeoutMs = TIMEOUT_MS): Promise<unknown> {
  const channel = new MessageChannel();
  try {
    return await bounded(new Promise<unknown>((resolve) => {
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => resolve(data);
      worker.postMessage(message, [channel.port2]);
    }), timeoutMs);
  } finally { channel.port1.close(); }
}

export async function notificationWorkerProblem(): Promise<"workerUnavailable" | null> {
  try {
    const worker = await activeWorker();
    return worker && await workerRequest(worker, { type: "nanobot:notification-probe" }) === "ready"
      ? null : "workerUnavailable";
  } catch { return "workerUnavailable"; }
}

export async function enableBrowserNotifications(): Promise<NotificationProblem | null> {
  const problem = notificationProblem();
  if (problem) return problem;
  try {
    const permission = Notification.permission === "granted"
      ? "granted" : await bounded(Notification.requestPermission(), 60_000);
    if (permission !== "granted") return permission === "denied" ? "denied" : "dismissed";
  } catch { return "permissionFailed"; }
  const workerProblem = await notificationWorkerProblem();
  if (!workerProblem) lastProblem = null;
  return workerProblem;
}

export function browserNotificationAvailable(): boolean {
  return !notificationProblem() && Notification.permission === "granted";
}

export function notificationTarget(value: string, offer = false): URL | null {
  if (offer && !value.startsWith("/#/")) return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin || url.username || url.password || url.search || url.pathname !== "/") return null;
    if (/^#\/(?:chat|temporary)\/[^?]+$/.test(url.hash)) return url;
    return !offer && (url.hash === "#/settings?section=notifications" || url.hash === "#/settings?section=appearance")
      ? url : null;
  } catch { return null; }
}

export function openNotificationTarget(url: URL): void {
  window.location.hash = url.hash;
  window.dispatchEvent(new Event(NOTIFICATION_OPEN_EVENT));
}

export async function submitBrowserOffer(
  offer: NotificationOffer,
  deadline: number,
  recheck: () => "failed" | "handled" | null,
): Promise<"failed" | "handled" | "submitted"> {
  const remaining = () => Math.min(TIMEOUT_MS, deadline - Date.now());
  try {
    const worker = await activeWorker(remaining());
    const skip = recheck();
    if (skip) return skip;
    if (!worker || remaining() <= 0) return "failed";
    const result = await workerRequest(worker, {
      type: "nanobot:notification-offer",
      key: offer.notice_id,
      url: offer.url,
      title: offer.title,
      body: offer.body,
      deadline,
    }, remaining());
    return result === "submitted" || result === "handled" ? result : "failed";
  } catch { return "failed"; }
}

export function notificationChatUrl(chatId: string, temporary: boolean, sessionKey = `websocket:${chatId}`): string {
  return `${window.location.origin}/${temporary ? "#/temporary/" : "#/chat/"}${encodeURIComponent(temporary ? chatId : sessionKey)}`;
}

interface NotificationPreview {
  title?: string;
  body?: string;
}

interface ShowNotificationOptions {
  key: string;
  url: string;
  test?: boolean;
  readPreview?: () => NotificationPreview | undefined;
}

export async function showBrowserNotification(body: string, options: ShowNotificationOptions): Promise<NotificationResult> {
  const result = await submitNotification(body, options).catch(() => "displayFailed" as const);
  if (result !== "skipped") {
    lastProblem = result === "submitted" ? null : result;
    window.dispatchEvent(new Event(NOTIFICATION_STATUS_EVENT));
  }
  return result;
}

async function submitNotification(body: string, options: ShowNotificationOptions): Promise<NotificationResult> {
  reconcileNotificationPermission();
  const eligible = () => options.test || (readLocalPreferences().browserNotifications && document.visibilityState !== "visible");
  if (!eligible()) return "skipped";
  const problem = notificationProblem();
  if (problem) return problem;
  if (Notification.permission !== "granted") return "dismissed";
  const preview = readLocalPreferences().notificationReplyPreview ? options.readPreview?.() : undefined;
  let worker: ServiceWorker | null;
  try { worker = await activeWorker(); }
  catch { return "workerUnavailable"; }
  if (!worker) return "workerUnavailable";
  if (!eligible()) return "skipped";
  try {
    const { key, url, test } = options;
    const allowPreview = readLocalPreferences().notificationReplyPreview;
    const data = await workerRequest(worker, {
      type: "nanobot:notify",
      key,
      url,
      test,
      ...(allowPreview && preview?.title ? { title: preview.title } : {}),
      body: allowPreview && preview?.body ? preview.body : body,
    });
    return data === "submitted" || data === "skipped" ? data : "displayFailed";
  } catch { return "workerUnavailable"; }
}
