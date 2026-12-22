import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebPushSettings } from "@/components/settings/notifications/WebPushSettings";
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

vi.mock("@/lib/browser-notifications", () => ({
  enableBrowserNotifications: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/hooks/useToastAttempt", () => ({
  useToastAttempt: () => () => ({ show: vi.fn(), current: () => true }),
}));

const client = { requestMutation: vi.fn() } as never;

function setupGlobals() {
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true, value: Object.assign(new EventTarget(), { getRegistration: vi.fn() }),
  });
  vi.stubGlobal("Notification", { permission: "granted" });
}

beforeEach(() => {
  setupGlobals();
  vi.mocked(getWebPushDevice).mockReset().mockResolvedValue(null);
  vi.mocked(subscribeWebPush).mockReset().mockResolvedValue(undefined);
  vi.mocked(unsubscribeWebPush).mockReset().mockResolvedValue(undefined);
  vi.mocked(sendWebPushTest).mockReset().mockResolvedValue(undefined);
  vi.mocked(setWebPushPreviews).mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("WebPushSettings", () => {
  it("uses a switch for enrollment and shows the bell test only when enrolled", async () => {
    render(<WebPushSettings client={client} />);
    const toggle = await screen.findByRole("switch", { name: "Web Push on this device" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: "Send test push" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Show push previews" })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(subscribeWebPush).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Send test push" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Show push previews" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send test push" }));
    await waitFor(() => expect(sendWebPushTest).toHaveBeenCalledTimes(1));

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(unsubscribeWebPush).toHaveBeenCalledTimes(1);
  });

  it("starts enrolled when a device is already registered", async () => {
    vi.mocked(getWebPushDevice).mockResolvedValue({ previews: false });
    render(<WebPushSettings client={client} />);
    const toggle = await screen.findByRole("switch", { name: "Web Push on this device" });
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(screen.getByRole("button", { name: "Send test push" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Show push previews" })).toHaveAttribute("aria-checked", "false");
  });
});
