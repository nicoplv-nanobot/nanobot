import { currentLocale } from "@/i18n";
import type { NanobotClient } from "./nanobot-client";

export interface WebPushStatus {
  enabled: boolean;
  public_key: string;
  device_count: number;
  device: { previews: boolean; preview_synced?: boolean } | null;
}

const DEVICE_ID_KEY = "nanobot.webpush.device_id";

export function webpushDeviceId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

async function pushRegistration(): Promise<ServiceWorkerRegistration> {
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active) throw new Error("Push service worker is not active");
  return registration;
}

function usesServerKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const saved = new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0));
  return saved.length === key.length && key.every((byte, index) => byte === saved[index]);
}

function fetchWebPushStatus(client: NanobotClient, endpoint?: string): Promise<WebPushStatus> {
  return client.requestMutation<WebPushStatus>("webpush.status", endpoint ? { endpoint } : {});
}

export async function getWebPushDevice(client: NanobotClient): Promise<WebPushStatus["device"]> {
  const subscription = await (await pushRegistration()).pushManager.getSubscription();
  if (!subscription) return null;
  const status = await fetchWebPushStatus(client, subscription.endpoint);
  return status.enabled && usesServerKey(subscription, urlBase64ToUint8Array(status.public_key)) ? status.device : null;
}

export async function subscribeWebPush(client: NanobotClient, previews: boolean): Promise<void> {
  const registration = await pushRegistration();
  let existing = await registration.pushManager.getSubscription();
  const status = await fetchWebPushStatus(client, existing?.endpoint);
  if (!status.enabled || !status.public_key) throw new Error("Push sender unavailable");
  const key = urlBase64ToUint8Array(status.public_key);
  if (existing && (!status.device || !usesServerKey(existing, key))) {
    await client.requestMutation("webpush.unsubscribe", { endpoint: existing.endpoint });
    await existing.unsubscribe();
    existing = null;
  }
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key.buffer as ArrayBuffer,
  });
  const json = subscription.toJSON() as { endpoint?: string; keys?: Record<string, string> };
  if (!json.endpoint || !json.keys) throw new Error("Browser returned an incomplete push subscription");
  await client.requestMutation("webpush.subscribe", {
    endpoint: json.endpoint,
    keys: json.keys,
    device_id: webpushDeviceId(),
    locale: currentLocale(),
    previews,
  });
}

export async function unsubscribeWebPush(client: NanobotClient): Promise<void> {
  const registration = await pushRegistration();
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await client.requestMutation("webpush.unsubscribe", { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
}

export async function setWebPushPreviews(client: NanobotClient, previews: boolean): Promise<void> {
  const result = await client.requestMutation<{ ok: boolean }>("notifications.preferences", {
    device_id: webpushDeviceId(), previews,
  });
  if (!result.ok) throw new Error("Notification preferences were not saved");
}

export async function sendWebPushTest(client: NanobotClient): Promise<void> {
  const subscription = await (await pushRegistration()).pushManager.getSubscription();
  if (!subscription) throw new Error("No push subscription on this device");
  const result = await client.requestMutation<{ accepted: boolean }>("webpush.test", { endpoint: subscription.endpoint });
  if (!result.accepted) throw new Error("Push test was not accepted");
}
