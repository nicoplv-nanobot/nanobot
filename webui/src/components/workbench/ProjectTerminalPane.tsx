import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useClient } from "@/providers/ClientProvider";
import { useThemeValue } from "@/hooks/useTheme";
import { readTerminalTheme } from "@/lib/terminal-theme";

const MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export default function ProjectTerminalPane({ sessionKey, active }: { sessionKey: string | null; active: boolean }) {
  const { t } = useTranslation();
  const { client } = useClient();
  const toast = useToast();
  const dark = useThemeValue() === "dark";
  const host = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const refitRef = useRef<(() => void) | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [endedAttempt, setEndedAttempt] = useState(-1);
  const error = t("workbench.terminalError");
  const label = t("workbench.terminal");

  useEffect(() => {
    const container = host.current;
    if (!container) return;
    const terminal = new Terminal({ scrollback: 1000, cursorBlink: true, fontSize: 13, allowProposedApi: false, theme: readTerminalTheme(document.documentElement.classList.contains("dark")) });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    terminalRef.current = terminal;
    let socket: WebSocket | null = null;
    let disposed = false;
    let failed = false;
    let pending = 0;
    const notifyError = () => {
      if (failed || disposed) return;
      failed = true;
      setEndedAttempt(attempt);
      toast?.({ message: error, tone: "error" });
    };
    const resize = () => {
      if (!container.clientWidth || !container.clientHeight) return;
      fit.fit();
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ cols: terminal.cols, rows: terminal.rows }));
    };
    refitRef.current = resize;
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    const encode = new TextEncoder();
    const input = terminal.onData((data) => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      const bytes = encode.encode(data);
      if (socket.bufferedAmount + bytes.length > MAX_BUFFER_BYTES) {
        notifyError();
        socket.close();
        return;
      }
      for (let offset = 0; offset < bytes.length; offset += 16384) socket.send(bytes.subarray(offset, offset + 16384));
    });
    void client.requestMutation<{ token: string }>("project.terminal.open", sessionKey === null
      ? {} : { session_key: sessionKey }).then(({ token }) => {
      if (disposed) return;
      if (typeof token !== "string" || !token) throw new Error("Missing terminal ticket");
      const url = new URL("/api/terminal", window.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("token", token);
      socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onopen = resize;
      socket.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (disposed || failed || !(data instanceof ArrayBuffer)) return;
        pending += data.byteLength;
        if (pending > MAX_BUFFER_BYTES) {
          notifyError();
          socket?.close();
          return;
        }
        terminal.write(new Uint8Array(data), () => { pending -= data.byteLength; });
      };
      socket.onclose = ({ code }) => {
        if (disposed) return;
        if (code !== 1000 && code !== 1001) notifyError();
        else setEndedAttempt(attempt);
      };
      socket.onerror = notifyError;
    }).catch(notifyError);
    return () => {
      disposed = true;
      refitRef.current = null;
      socket?.close();
      observer.disconnect();
      input.dispose();
      terminal.dispose();
      terminalRef.current = null;
    };
  }, [attempt, client, error, sessionKey, toast]);

  useEffect(() => {
    if (!terminalRef.current) return;
    terminalRef.current.options.theme = readTerminalTheme(dark);
    // Theme styles (paper, sunset, …) override the same variables without
    // flipping light/dark; re-read them when the root attributes change.
    const observer = new MutationObserver(() => {
      if (terminalRef.current) terminalRef.current.options.theme = readTerminalTheme(dark);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme-style"] });
    return () => observer.disconnect();
  }, [attempt, dark]);

  useEffect(() => {
    if (!active) return;
    // Refit when the pane becomes the displayed one: compact mode keeps
    // terminal panes mounted while hidden, and the first fit may have run
    // against a zero-size host.
    refitRef.current?.();
    terminalRef.current?.focus();
  }, [active, attempt]);

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background p-2 text-foreground"
      style={{ paddingTop: "calc(var(--pane-topbar-inset, var(--topbar-overlay-inset, 0px)) + 0.5rem)" }}
      aria-label={label}>
      <div ref={host} className="min-h-0 w-full min-w-0 flex-1 overflow-hidden" />
      {endedAttempt === attempt && <div className="shrink-0 p-1">
        <Button type="button" size="sm" variant="secondary" onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</Button>
      </div>}
    </div>
  );
}
