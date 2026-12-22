import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationSettings } from "@/components/settings/notifications/NotificationSettings";
import { ToastProvider } from "@/components/ui/toast";
import { enableBrowserNotifications } from "@/lib/browser-notifications";
import { LOCAL_PREFS_STORAGE_KEY, readLocalPreferences } from "@/lib/local-preferences";
import type { NanobotClient } from "@/lib/nanobot-client";
import {
  getWebPushDevice, sendWebPushTest, setWebPushPreviews, subscribeWebPush, unsubscribeWebPush,
} from "@/lib/webpush";

vi.mock("@/lib/webpush", () => ({
  getWebPushDevice: vi.fn(),
  sendWebPushTest: vi.fn(),
  setWebPushPreviews: vi.fn(),
  subscribeWebPush: vi.fn(),
  unsubscribeWebPush: vi.fn(),
}));

vi.mock("@/lib/browser-notifications", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/browser-notifications")>(),
  enableBrowserNotifications: vi.fn().mockResolvedValue(null),
  notificationProblem: () => null,
  notificationWorkerProblem: async () => null,
}));

const requestMutation = vi.fn();
const client = { requestMutation } as unknown as NanobotClient;

function Settings() {
  const [preferences, setPreferences] = useState(readLocalPreferences);
  return <NotificationSettings localPrefs={preferences} onChangeLocalPrefs={setPreferences} client={client} />;
}

const automaticSwitch = () => screen.getByRole("switch", { name: "Automatic task notifications" });
const backgroundSwitch = () => screen.getByRole("switch", { name: "Background notifications" });
const previewSwitch = () => screen.getByRole("switch", { name: "Show notification previews" });

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true, value: new EventTarget(),
  });
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.mocked(enableBrowserNotifications).mockClear();
  vi.mocked(getWebPushDevice).mockReset().mockResolvedValue(null);
  vi.mocked(subscribeWebPush).mockReset().mockResolvedValue(undefined);
  vi.mocked(unsubscribeWebPush).mockReset().mockResolvedValue(undefined);
  vi.mocked(sendWebPushTest).mockReset().mockResolvedValue(undefined);
  vi.mocked(setWebPushPreviews).mockReset().mockResolvedValue(undefined);
  requestMutation.mockReset().mockImplementation(async (_action, { automatic = null }) => ({ automatic }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
  localStorage.clear();
});

describe("unified notification settings", () => {
  it("enables delivery without automatic alerts, tests only the enrolled device, and confirms only provider acceptance", async () => {
    render(<Settings />, { wrapper: ToastProvider });
    const toggle = backgroundSwitch();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(automaticSwitch()).toHaveAttribute("aria-checked", "false");
    expect(previewSwitch()).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: "Send test push" })).not.toBeInTheDocument();
    expect(enableBrowserNotifications).not.toHaveBeenCalled();
    expect(subscribeWebPush).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(subscribeWebPush).toHaveBeenCalledTimes(1);
    expect(subscribeWebPush).toHaveBeenCalledWith(client, false);
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(requestMutation).toHaveBeenCalledWith("notifications.policy", {});
    expect(screen.getByRole("switch", { name: "Browser notifications" })).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByRole("button", { name: "Send test push" }));
    expect(await screen.findByText("The push service accepted the test. This does not confirm it appeared on this device.")).toBeInTheDocument();
    expect(sendWebPushTest).toHaveBeenCalledTimes(1);
    expect(sendWebPushTest).toHaveBeenCalledWith(client);

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(unsubscribeWebPush).toHaveBeenCalledTimes(1);
    expect(unsubscribeWebPush).toHaveBeenCalledWith(client);
    expect(requestMutation).toHaveBeenCalledTimes(1);
  });

  it("preserves live-only legacy automatic alerts until the user explicitly changes the gateway policy", async () => {
    localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 1, browserNotifications: true }));
    render(<Settings />);
    await waitFor(() => expect(automaticSwitch()).toBeEnabled());
    expect(automaticSwitch()).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Browser only")).toBeVisible();
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(requestMutation).toHaveBeenCalledWith("notifications.policy", {});

    fireEvent.click(automaticSwitch());
    await waitFor(() => expect(automaticSwitch()).toHaveAttribute("aria-checked", "false"));
    expect(requestMutation).toHaveBeenLastCalledWith("notifications.policy", { automatic: false });
    fireEvent.click(automaticSwitch());
    await waitFor(() => expect(automaticSwitch()).toHaveAttribute("aria-checked", "true"));
    expect(requestMutation).toHaveBeenLastCalledWith("notifications.policy", { automatic: true });
    expect(screen.queryByText("Browser only")).not.toBeInTheDocument();
  });

  it.each([
    [true, false, true, false, true],
    [true, true, false, false, false],
    [true, true, true, true, false],
    [false, false, true, true, false],
    [false, true, false, false, false],
  ])("migrates browser %s with old preview %s and enrolled push preview %s to %s", async (
    browserNotifications, notificationReplyPreview, pushPreviews, expected, reducesPushPreviews,
  ) => {
    localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
      schemaVersion: 1, browserNotifications, notificationReplyPreview,
    }));
    vi.mocked(getWebPushDevice).mockResolvedValue({ previews: pushPreviews });
    render(<Settings />);
    expect(previewSwitch()).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(backgroundSwitch()).toBeEnabled());
    expect(backgroundSwitch()).toHaveAttribute("aria-checked", "true");
    expect(previewSwitch()).toHaveAttribute("aria-checked", String(expected));
    expect(setWebPushPreviews).toHaveBeenCalledTimes(reducesPushPreviews ? 1 : 0);
    if (reducesPushPreviews) expect(setWebPushPreviews).toHaveBeenCalledWith(client, false);
    expect(enableBrowserNotifications).not.toHaveBeenCalled();
    expect(subscribeWebPush).not.toHaveBeenCalled();

    fireEvent.click(previewSwitch());
    await waitFor(() => expect(previewSwitch()).toHaveAttribute("aria-checked", String(!expected)));
    expect(setWebPushPreviews).toHaveBeenLastCalledWith(client, !expected);
  });

  it("restores an enrolled push-only preview preference even if there were no saved local preferences", async () => {
    vi.mocked(getWebPushDevice).mockResolvedValue({ previews: true });
    render(<Settings />);
    await waitFor(() => expect(previewSwitch()).toHaveAttribute("aria-checked", "true"));
    expect(setWebPushPreviews).not.toHaveBeenCalled();
  });

  it("keeps a legacy preview disagreement private locally when the update fails, and retries the gateway opt-out", async () => {
    localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 1, browserNotifications: true }));
    vi.mocked(getWebPushDevice).mockResolvedValue({ previews: true });
    vi.mocked(setWebPushPreviews).mockRejectedValueOnce(new Error("Offline"));
    render(<Settings />, { wrapper: ToastProvider });
    fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
    await waitFor(() => expect(setWebPushPreviews).toHaveBeenCalledTimes(2));
    expect(setWebPushPreviews).toHaveBeenLastCalledWith(client, false);
    expect(previewSwitch()).toHaveAttribute("aria-checked", "false");
    expect(backgroundSwitch()).toHaveAttribute("aria-checked", "true");
  });
});
