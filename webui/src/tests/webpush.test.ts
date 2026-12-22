import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppLanguage } from "@/i18n";
import type { NanobotClient } from "@/lib/nanobot-client";
import { sendWebPushTest, setWebPushPreviews, subscribeWebPush } from "@/lib/webpush";

const requestMutation = vi.fn();
const client = { requestMutation } as unknown as NanobotClient;
const endpoint = "https://push.example/device";
const keys = { auth: "test-auth", p256dh: "test-key" };
const getSubscription = vi.fn();
const subscribe = vi.fn();

beforeEach(() => {
  localStorage.clear();
  requestMutation.mockReset();
  getSubscription.mockReset().mockResolvedValue(null);
  subscribe.mockReset().mockResolvedValue({ toJSON: () => ({ endpoint, keys }) });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ active: {}, pushManager: { getSubscription, subscribe } }) },
  });
});

afterEach(async () => {
  Reflect.deleteProperty(navigator, "serviceWorker");
  await setAppLanguage("en");
  localStorage.clear();
});

describe("Web Push settings mutations", () => {
  it("subscribes with the WebUI locale and updates previews by the same device ID, not by endpoint", async () => {
    await setAppLanguage("pt-BR");
    requestMutation.mockResolvedValueOnce({ enabled: true, public_key: "AQ", device: null }).mockResolvedValue({ ok: true });
    await subscribeWebPush(client, false);
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: Uint8Array.of(1).buffer });
    expect(requestMutation).toHaveBeenNthCalledWith(1, "webpush.status", {});
    expect(requestMutation).toHaveBeenNthCalledWith(2, "webpush.subscribe", {
      endpoint, keys, device_id: expect.any(String), locale: "pt-BR", previews: false,
    });
    const device = requestMutation.mock.calls[1][1].device_id;
    await setWebPushPreviews(client, true);
    expect(requestMutation).toHaveBeenNthCalledWith(3, "notifications.preferences", { device_id: device, previews: true });
  });

  it("only treats an accepted response from testing this endpoint as a successful push test", async () => {
    getSubscription.mockResolvedValue({ endpoint });
    requestMutation.mockResolvedValueOnce({ accepted: false }).mockResolvedValueOnce({ accepted: true });
    await expect(sendWebPushTest(client)).rejects.toThrow("Push test was not accepted");
    await expect(sendWebPushTest(client)).resolves.toBeUndefined();
    expect(requestMutation).toHaveBeenLastCalledWith("webpush.test", { endpoint });
  });
});
