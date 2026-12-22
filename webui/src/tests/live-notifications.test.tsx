import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationOffer } from "../../../packages/client-events/notifications";
import { BrowserNotifications } from "@/components/BrowserNotifications";
import { ToastProvider } from "@/components/ui/toast";
import { currentLocale, setAppLanguage } from "@/i18n";
import { DEFAULT_LOCAL_PREFS, readLocalPreferences, writeLocalPreferences } from "@/lib/local-preferences";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ConnectionStatus } from "@/lib/types";
import { webpushDeviceId } from "@/lib/webpush";

const { playTurnCompleteSound } = vi.hoisted(() => ({ playTurnCompleteSound: vi.fn() }));
vi.mock("@/lib/notification-sound", () => ({ playTurnCompleteSound }));
const postMessage = vi.fn();
const getRegistration = vi.fn();
const worker = { postMessage };

function fakeClient() {
  let connectionSession: symbol | undefined = Symbol();
  let statusHandler: ((status: ConnectionStatus) => void) | undefined;
  let offerHandler: Parameters<NanobotClient["onNotificationOffer"]>[0] | undefined;
  const client = {
    get connectionSession() { return connectionSession; },
    onStatus(handler: typeof statusHandler) {
      statusHandler = handler;
      statusHandler?.("open");
      return () => { statusHandler = undefined; };
    },
    onNotificationOffer(handler: typeof offerHandler) {
      offerHandler = handler;
      return () => { offerHandler = undefined; };
    },
    sendNotificationPresence: vi.fn(),
    sendNotificationAck: vi.fn(),
  };
  return {
    client,
    emit(overrides: Partial<NotificationOffer> = {}) {
      offerHandler?.({
        event: "notification_offer", mode: "browser", chat_id: "target", notice_id: "notice:shared",
        url: "/#/chat/websocket%3Atarget", title: "Gateway title", body: "Gateway body",
        expires_at_ms: Date.now() + 1_500, ttl_ms: 1_500, ...overrides,
      }, connectionSession!);
    },
    status(status: ConnectionStatus) {
      connectionSession = status === "open" ? Symbol() : undefined;
      statusHandler?.(status);
    },
  };
}

function setVisible(visible: boolean) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: visible ? "visible" : "hidden" });
}

beforeEach(() => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal("MessageChannel", class {
    port1 = { onmessage: null as ((event: MessageEvent) => void) | null, close: vi.fn() };
    port2 = { reply: (data: unknown) => this.port1.onmessage?.({ data } as MessageEvent) };
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true, value: Object.assign(new EventTarget(), { getRegistration }),
  });
  getRegistration.mockReset().mockResolvedValue({ active: worker });
  postMessage.mockReset().mockImplementation((_data, [port]) => { queueMicrotask(() => port.reply("submitted")); });
  playTurnCompleteSound.mockClear();
  setVisible(false);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "serviceWorker");
  Reflect.deleteProperty(document, "visibilityState");
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

describe("live notification handshake", () => {
  it("publishes installation, current UI locale, raw route, state and preferences on changes and heartbeat", async () => {
    const fake = fakeClient();
    const send = fake.client.sendNotificationPresence;
    const { rerender, unmount } = render(<BrowserNotifications client={fake.client} chatId={null} />);
    expect(send).toHaveBeenLastCalledWith({
      device_id: webpushDeviceId(), browser: true, legacy_automatic: false, previews: false,
      locale: currentLocale(), visible: false, focused: false, chat_id: null,
    });
    rerender(<BrowserNotifications client={fake.client} chatId="raw:chat" />);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ chat_id: "raw:chat" }));
    setVisible(true);
    fireEvent(document, new Event("visibilitychange"));
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }));
    vi.mocked(document.hasFocus).mockReturnValue(true);
    fireEvent.focus(window);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ focused: true }));
    vi.mocked(document.hasFocus).mockReturnValue(false);
    fireEvent.blur(window);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ focused: false }));
    writeLocalPreferences({ ...readLocalPreferences(), notificationLegacyAutomatic: true, notificationReplyPreview: true });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ legacy_automatic: true, previews: true }));
    const initialLocale = currentLocale();
    const nextLocale = initialLocale === "en" ? "zh-CN" : "en";
    try {
      await act(async () => { await setAppLanguage(nextLocale); });
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ locale: nextLocale }));
    } finally { await act(async () => { await setAppLanguage(initialLocale); }); }
    fake.status("reconnecting");
    send.mockClear();
    fireEvent.blur(window);
    expect(send).not.toHaveBeenCalled();
    fake.status("open");
    expect(send).toHaveBeenCalledOnce();
    unmount();

    vi.useFakeTimers();
    const heartbeat = render(<BrowserNotifications client={fake.client} chatId={null} />);
    send.mockClear();
    vi.advanceTimersByTime(5_000);
    expect(send).toHaveBeenCalledOnce();
    heartbeat.unmount();
    vi.advanceTimersByTime(5_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it("uses the Toast for an in-app offer and only chimes once, with a same-origin temporary link", () => {
    const fake = fakeClient();
    setVisible(true);
    render(<ToastProvider><BrowserNotifications client={fake.client} chatId="reading" /></ToastProvider>);
    const offer = { mode: "in_app", url: "/#/temporary/target", title: "服务端标题", body: "服务端消息" } as const;
    act(() => fake.emit(offer));
    expect(screen.getByText(offer.title)).toBeInTheDocument();
    expect(screen.getByText(offer.body)).toBeInTheDocument();
    expect(fake.client.sendNotificationAck).toHaveBeenLastCalledWith({
      device_id: webpushDeviceId(), notice_id: "notice:shared", status: "in_app",
    }, fake.client.connectionSession);
    act(() => fake.emit(offer));
    expect(fake.client.sendNotificationAck).toHaveBeenLastCalledWith(expect.objectContaining({ status: "handled" }), fake.client.connectionSession);
    expect(postMessage).not.toHaveBeenCalled();
    expect(playTurnCompleteSound).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(window.location.hash).toBe("#/temporary/target");
  });

  it("acks an actual reader, but fails unsafe, expired, disabled or mismatched offers without sound", () => {
    const fake = fakeClient();
    setVisible(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    const { rerender } = render(<BrowserNotifications client={fake.client} chatId="target" />);
    fake.emit();
    const statuses = () => fake.client.sendNotificationAck.mock.calls.map(([ack]) => ack.status);
    expect(statuses()).toEqual(["handled"]);
    rerender(<BrowserNotifications client={fake.client} chatId="other" />);
    fake.emit();
    fake.emit({ mode: "in_app", url: "//other.example/#/chat/target" });
    fake.emit({ mode: "in_app", expires_at_ms: Date.now() - 1 });
    fake.emit({ mode: "in_app", ttl_ms: 0 });
    writeLocalPreferences(DEFAULT_LOCAL_PREFS);
    setVisible(false);
    fake.emit();
    expect(statuses()).toEqual(["handled", "failed", "failed", "failed", "failed", "failed"]);
    expect(getRegistration).not.toHaveBeenCalled();
    expect(playTurnCompleteSound).not.toHaveBeenCalled();
  });

  it("chimes only for worker submission and does not treat an ambiguous worker skip as handled", async () => {
    const fake = fakeClient();
    render(<BrowserNotifications client={fake.client} chatId={null} />);
    fake.emit();
    await waitFor(() => expect(fake.client.sendNotificationAck).toHaveBeenCalledOnce());
    expect(postMessage).toHaveBeenCalledWith({
      type: "nanobot:notification-offer", key: "notice:shared", url: "/#/chat/websocket%3Atarget",
      title: "Gateway title", body: "Gateway body", deadline: expect.any(Number),
    }, expect.any(Array));
    expect(playTurnCompleteSound).toHaveBeenCalledOnce();
    for (const [result, status] of [["handled", "handled"], ["skipped", "failed"], ["displayFailed", "failed"]]) {
      postMessage.mockImplementationOnce((_data, [port]) => { queueMicrotask(() => port.reply(result)); });
      fake.emit({ notice_id: result });
      await waitFor(() => expect(fake.client.sendNotificationAck).toHaveBeenLastCalledWith(
        expect.objectContaining({ notice_id: result, status }), fake.client.connectionSession));
    }
    expect(playTurnCompleteSound).toHaveBeenCalledOnce();
  });

  it("does not show an offer with a preview after the user turns previews off", () => {
    const fake = fakeClient();
    setVisible(true);
    render(<ToastProvider><BrowserNotifications client={fake.client} chatId="other" /></ToastProvider>);
    fake.emit({ mode: "in_app", has_preview: true, body: "Private reply" });
    expect(screen.queryByText("Private reply")).not.toBeInTheDocument();
    expect(fake.client.sendNotificationAck).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "failed" }), fake.client.connectionSession);
    expect(playTurnCompleteSound).not.toHaveBeenCalled();
  });

  it("rechecks the active route when worker lookup is delayed", async () => {
    const fake = fakeClient();
    let finish!: (registration: unknown) => void;
    getRegistration.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<BrowserNotifications client={fake.client} chatId={null} />);
    fake.emit();
    setVisible(true);
    vi.mocked(document.hasFocus).mockReturnValue(true);
    rerender(<BrowserNotifications client={fake.client} chatId="target" />);
    await act(async () => { finish({ active: worker }); });
    expect(fake.client.sendNotificationAck).toHaveBeenLastCalledWith(expect.objectContaining({ status: "handled" }), fake.client.connectionSession);
    expect(postMessage).not.toHaveBeenCalled();
    expect(playTurnCompleteSound).not.toHaveBeenCalled();
  });
});
