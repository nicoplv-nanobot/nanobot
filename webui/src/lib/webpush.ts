import type { NanobotClient } from "./nanobot-client";

export interface WebPushStatus {
  enabled: boolean;
  public_key: string;
  device_count: number;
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

export async function fetchWebPushStatus(client: NanobotClient): Promise<WebPushStatus | null> {
  try {
    return await client.requestMutation<WebPushStatus>("webpush.status", {});
  } catch {
    return null;
  }
}

export async function subscribeWebPush(client: NanobotClient, previews: boolean): Promise<PushSubscription | null> {
  const status = await fetchWebPushStatus(client);
  if (!status?.public_key || !("PushManager" in window)) return null;
  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(status.public_key).buffer as ArrayBuffer,
  });
  const json = subscription.toJSON() as { endpoint?: string; keys?: Record<string, string> };
  if (!json.endpoint || !json.keys) return null;
  await client.requestMutation("webpush.subscribe", {
    endpoint: json.endpoint,
    keys: json.keys,
    device_id: webpushDeviceId(),
    locale: navigator.language || "en",
    previews,
  });
  return subscription;
}

export async function unsubscribeWebPush(client: NanobotClient): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await client.requestMutation("webpush.unsubscribe", { endpoint: subscription.endpoint });
    await subscription.unsubscribe();
  }
}

export async function setWebPushPreviews(client: NanobotClient, previews: boolean): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await client.requestMutation("webpush.set_previews", { endpoint: subscription.endpoint, previews });
  }
}

export async function sendWebPushTest(client: NanobotClient): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await client.requestMutation("webpush.test", { endpoint: subscription.endpoint });
  }
}
