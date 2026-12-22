import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserNotificationSettings } from "@/components/settings/notifications/BrowserNotificationSettings";
import { NotificationSettings } from "@/components/settings/notifications/NotificationSettings";
import { ToastProvider } from "@/components/ui/toast";
import { useBrowserNotificationLifecycle } from "@/components/BrowserNotifications";
import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import { enableBrowserNotifications, NOTIFICATION_OPEN_EVENT, notificationChatUrl, notificationProblem, showBrowserNotification } from "@/lib/browser-notifications";
import { DEFAULT_LOCAL_PREFS, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";

const requestPermission = vi.fn();
const postMessage = vi.fn();
const worker = { postMessage };
const getRegistration = vi.fn();

function Harness({ enabled = false }: { enabled?: boolean }) {
  const [preferences, setPreferences] = useState({ ...DEFAULT_LOCAL_PREFS, browserNotifications: enabled });
  return <BrowserNotificationSettings localPrefs={preferences} onChangeLocalPrefs={setPreferences} />;
}

function LifecycleHarness({ settings = true }: { settings?: boolean }) {
  useBrowserNotificationLifecycle();
  const preferences = useLocalPreferences();
  return settings ? <BrowserNotificationSettings localPrefs={preferences}
    onChangeLocalPrefs={(update) => writeLocalPreferences(typeof update === "function" ? update(readLocalPreferences()) : update)} /> : null;
}

function setupNotificationEnv() {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  vi.stubGlobal("MessageChannel", class {
    port1 = { onmessage: null as ((event: MessageEvent) => void) | null, close: vi.fn() };
    port2 = { reply: (data: unknown) => this.port1.onmessage?.({ data } as MessageEvent) };
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: Object.assign(new EventTarget(), { getRegistration, controller: worker }) });
  getRegistration.mockReset().mockResolvedValue({ active: worker });
  postMessage.mockReset().mockImplementation((data, ports) => { queueMicrotask(() => ports[0].reply(data.type === "nanobot:notification-probe" ? "ready" : "submitted")); });
  requestPermission.mockReset().mockImplementation(() => {
    vi.stubGlobal("Notification", { permission: "granted", requestPermission });
    return Promise.resolve("granted");
  });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true });
}

function teardownNotificationEnv() {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
  Reflect.deleteProperty(document, "visibilityState");
  localStorage.clear();
}

function resetNotificationEnv() {
  teardownNotificationEnv();
  setupNotificationEnv();
}

beforeEach(setupNotificationEnv);
afterEach(teardownNotificationEnv);

describe("notification permission and delivery boundary", () => {
  it("validates permission boundaries, synchronous gesture requests, registration failures, and wait timeouts", async () => {
    vi.stubGlobal("isSecureContext", false);
    expect(notificationProblem()).toBe("insecure");
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("Notification", undefined);
    expect(notificationProblem()).toBe("unsupported");
    vi.stubGlobal("Notification", { permission: "denied" });
    expect(notificationProblem()).toBe("denied");
    resetNotificationEnv();

    for (const permission of ["default", "denied"] as const) {
      requestPermission.mockResolvedValue(permission);
      expect(await enableBrowserNotifications(), permission).toBe(permission === "default" ? "dismissed" : "denied");
      resetNotificationEnv();
    }

    const enabling = enableBrowserNotifications();
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(await enabling).toBeNull();
    getRegistration.mockResolvedValue({ installing: worker });
    expect(await enableBrowserNotifications()).toBe("workerUnavailable");
    resetNotificationEnv();

    requestPermission.mockRejectedValue(new Error("permission blocked"));
    expect(await enableBrowserNotifications()).toBe("permissionFailed");
    requestPermission.mockResolvedValue("granted");
    getRegistration.mockRejectedValue(new Error("storage blocked"));
    expect(await enableBrowserNotifications()).toBe("workerUnavailable");
    resetNotificationEnv();

    vi.useFakeTimers();
    vi.stubGlobal("Notification", { permission: "granted" });
    getRegistration.mockImplementationOnce(() => new Promise(() => {}));
    const boundedEnable = enableBrowserNotifications();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await boundedEnable).toBe("workerUnavailable");
    postMessage.mockImplementation(() => {});
    const showing = showBrowserNotification("Task completed", { key: "one", url: notificationChatUrl("one", false) });
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await showing).toBe("workerUnavailable");
    resetNotificationEnv();

    vi.useFakeTimers();
    vi.stubGlobal("Notification", { permission: "granted" });
    postMessage.mockImplementation(() => {});
    const legacyEnable = enableBrowserNotifications();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await legacyEnable).toBe("workerUnavailable");
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("delivers via worker without Notification constructor, skips when visible/disabled, gates reply previews, and builds credential-free URLs", async () => {
    const constructor = vi.fn(() => { throw new TypeError("Mobile constructor unavailable"); });
    vi.stubGlobal("Notification", Object.assign(constructor, { permission: "granted" }));
    const options = { key: "one", url: notificationChatUrl("one", false) };
    expect(await showBrowserNotification("Task completed", options)).toBe("submitted");
    expect(constructor).not.toHaveBeenCalled();
    postMessage.mockImplementation(() => { throw new Error("worker stopped"); });
    expect(await showBrowserNotification("Task completed", options)).toBe("workerUnavailable");
    resetNotificationEnv();

    vi.stubGlobal("Notification", { permission: "granted" });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    expect(await showBrowserNotification("Task completed", options)).toBe("skipped");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    let finish!: (registration: unknown) => void;
    getRegistration.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = showBrowserNotification("Task completed", options);
    writeLocalPreferences(DEFAULT_LOCAL_PREFS);
    finish({ active: worker });
    expect(await pending).toBe("skipped");
    expect(await showBrowserNotification("Task completed", options)).toBe("skipped");
    expect(postMessage).not.toHaveBeenCalled();
    resetNotificationEnv();

    vi.stubGlobal("Notification", { permission: "granted" });
    writeLocalPreferences({ ...readLocalPreferences(), notificationReplyPreview: true });
    const previewPending = showBrowserNotification("Task completed", {
      key: "one",
      url: notificationChatUrl("one", false),
      readPreview: () => ({ title: "secret prompt", body: "secret" }),
    });
    writeLocalPreferences({ ...readLocalPreferences(), notificationReplyPreview: false });
    expect(await previewPending).toBe("submitted");
    expect(postMessage.mock.calls[0][0].body).toBe("Task completed");
    expect(postMessage.mock.calls[0][0].title).toBeUndefined();
    expect(JSON.stringify(postMessage.mock.calls[0][0])).not.toContain("secret");

    window.history.replaceState(null, "", "/?token=secret#/chat/old");
    expect(notificationChatUrl("a/b", false)).toBe(`${window.location.origin}/#/chat/websocket%3Aa%2Fb`);
    expect(notificationChatUrl("temp", true)).toBe(`${window.location.origin}/#/temporary/temp`);
    window.history.replaceState(null, "", "/");
  });
});

describe("notification settings", () => {
  const showSettings = () => Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  beforeEach(showSettings);
  function resetSettingsEnv() {
    resetNotificationEnv();
    showSettings();
  }

  it("keeps sound independent, explains unavailable support, and supports permission retry, test, disable, and opt-in reply preview", async () => {
    vi.stubGlobal("Notification", undefined);
    function Page() {
      const [preferences, setPreferences] = useState(DEFAULT_LOCAL_PREFS);
      return <NotificationSettings localPrefs={preferences} onChangeLocalPrefs={setPreferences} />;
    }
    render(<Page />);
    expect(screen.getByRole("switch", { name: "Browser notifications" })).toBeDisabled();
    const sound = screen.getByRole("switch", { name: "Notification sound" });
    expect(sound).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sound);
    expect(sound).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: "Browser notifications" })).toHaveAttribute("aria-checked", "false");
    resetSettingsEnv();

    vi.stubGlobal("Notification", undefined);
    render(<Harness />, { wrapper: ToastProvider });
    expect(screen.getByRole("switch", { name: "Browser notifications" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("This browser doesn’t support notifications");
    resetSettingsEnv();

    requestPermission.mockResolvedValueOnce("default").mockImplementationOnce(() => {
      vi.stubGlobal("Notification", { permission: "granted", requestPermission });
      return Promise.resolve("granted");
    });
    render(<Harness />, { wrapper: ToastProvider });
    const toggle = screen.getByRole("switch", { name: "Browser notifications" });
    fireEvent.click(toggle);
    await screen.findByText("Permission was not granted. Turn on notifications and choose Allow.");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Test notification" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Test notification" }));
    await screen.findByText(/Sent to the browser/);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: "Test notification" })).not.toBeInTheDocument();
    resetSettingsEnv();

    vi.stubGlobal("Notification", { permission: "granted", requestPermission });
    render(<Page />);
    const notificationsToggle = screen.getByRole("switch", { name: "Browser notifications" });
    const previewToggle = screen.getByRole("switch", { name: "Show notification previews" });
    expect(previewToggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(previewToggle);
    expect(previewToggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(previewToggle);
    expect(previewToggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(notificationsToggle);
    await waitFor(() => expect(notificationsToggle).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(notificationsToggle);
    expect(previewToggle).toBeInTheDocument();
  });

  it("reconciles external revocation, supports unavailable worker retry, and ignores late permission results after unmount", async () => {
    vi.stubGlobal("Notification", { permission: "granted" });
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true, notificationSound: true });
    const { rerender } = render(<LifecycleHarness settings={false} />, { wrapper: ToastProvider });
    vi.stubGlobal("Notification", { permission: "denied" });
    fireEvent.focus(window);
    expect(readLocalPreferences()).toMatchObject({ browserNotifications: false, notificationSound: true });
    rerender(<LifecycleHarness />);
    expect(screen.getByRole("alert")).toHaveTextContent("Notification permission was revoked");
    expect(screen.queryByRole("button", { name: "Test notification" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    vi.stubGlobal("Notification", { permission: "granted", requestPermission });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(screen.getByRole("switch")).toBeEnabled();
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Browser notifications" })).toHaveAttribute("aria-checked", "true"));
    resetSettingsEnv();

    vi.stubGlobal("Notification", { permission: "granted" });
    getRegistration.mockResolvedValue(null);
    render(<Harness enabled />, { wrapper: ToastProvider });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("notification service is not ready"));
    fireEvent.click(screen.getByRole("switch", { name: "Browser notifications" }));
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    getRegistration.mockResolvedValue({ active: worker });
    const retry = screen.getByRole("button", { name: "Check again" });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument());
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    resetSettingsEnv();

    let resolve!: (permission: string) => void;
    requestPermission.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const save = vi.fn();
    const { unmount } = render(<BrowserNotificationSettings localPrefs={DEFAULT_LOCAL_PREFS} onChangeLocalPrefs={save} />);
    fireEvent.click(screen.getByRole("switch"));
    unmount();
    await act(async () => { resolve("granted"); });
    expect(save).not.toHaveBeenCalled();
  });
});

it("keeps validated notification navigation alive through sign-out and reveals the owning host", () => {
  function AuthBoundary({ authenticated }: { authenticated: boolean }) {
    useBrowserNotificationLifecycle();
    return authenticated ? <div data-authenticated /> : null;
  }
  const { rerender } = render(<AuthBoundary authenticated />);
  const reveal = vi.fn();
  window.addEventListener(NOTIFICATION_OPEN_EVENT, reveal);
  const url = notificationChatUrl("clicked", false);
  const send = (source: unknown, target: string) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
    source: source as Window, data: { type: "nanobot:notification-click", url: target },
  }));
  send(window, url);
  send(worker, "https://wrong-host.example/#/chat/other");
  expect(reveal).not.toHaveBeenCalled();
  send(worker, url);
  expect(window.location.hash).toBe("#/chat/websocket%3Aclicked");
  expect(reveal).toHaveBeenCalledOnce();
  window.location.hash = "#/settings?section=notifications";
  rerender(<AuthBoundary authenticated={false} />);
  send(worker, url);
  expect(window.location.hash).toBe("#/chat/websocket%3Aclicked");
  rerender(<AuthBoundary authenticated />);
  expect(window.location.hash).toBe("#/chat/websocket%3Aclicked");
  window.removeEventListener(NOTIFICATION_OPEN_EVENT, reveal);
  window.history.replaceState(null, "", "/");
});
