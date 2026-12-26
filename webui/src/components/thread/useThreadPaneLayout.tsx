import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";

interface ThreadPaneLayout {
  composerActive: boolean;
  sidebarOpen: boolean;
  contextSidebarHost: HTMLElement | null;
}

export function useThreadPaneLayout({
  composerActive, sidebarOpen, contextSidebarHost,
}: ThreadPaneLayout) {
  const [localComposerHost, setLocalComposerHost] = useState<HTMLDivElement | null>(null);
  // Keep the same form when the local Welcome/Suspense viewport gives way to
  // the conversation viewport (including during the first send).
  const [composerMount] = useState(() => document.createElement("div"));
  const detachedFocus = useRef<HTMLElement | null>(null);
  const setInlineHost = useCallback((host: HTMLDivElement | null) => {
    if (!host) {
      const active = document.activeElement;
      detachedFocus.current = active instanceof HTMLElement && composerMount.contains(active) ? active : null;
    }
    setLocalComposerHost(host);
  }, [composerMount]);
  useLayoutEffect(() => {
    const previousFocus = detachedFocus.current;
    detachedFocus.current = null;
    if (!localComposerHost || composerMount.parentElement === localComposerHost) return;
    const active = document.activeElement === document.body ? previousFocus : document.activeElement;
    const focused = composerActive && active instanceof HTMLElement && composerMount.contains(active) ? active : null;
    localComposerHost.appendChild(composerMount);
    focused?.focus({ preventScroll: true });
  }, [localComposerHost, composerMount, composerActive]);
  useLayoutEffect(() => () => composerMount.remove(), [composerMount]);

  const [composerSurface, setComposerSurface] = useState<HTMLDivElement | null>(null);
  const alignSidebar = useCallback(() => {
    if (!sidebarOpen || !contextSidebarHost || !composerSurface) return;
    const inset = Math.max(0, contextSidebarHost.getBoundingClientRect().bottom - composerSurface.getBoundingClientRect().bottom);
    const nextValue = `${inset}px`;
    if (contextSidebarHost.style.getPropertyValue("--sidebar-bottom-inset") !== nextValue) {
      contextSidebarHost.style.setProperty("--sidebar-bottom-inset", nextValue);
    }
  }, [contextSidebarHost, composerSurface, sidebarOpen]);
  useLayoutEffect(() => {
    if (!sidebarOpen || !contextSidebarHost || !composerSurface) return;
    alignSidebar();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(alignSidebar);
    observer?.observe(contextSidebarHost);
    observer?.observe(composerMount);
    observer?.observe(composerSurface);
    return () => {
      observer?.disconnect();
      contextSidebarHost.style.removeProperty("--sidebar-bottom-inset");
    };
  }, [alignSidebar, contextSidebarHost, sidebarOpen, localComposerHost, composerMount, composerSurface]);
  const inlineComposerHost = useMemo(() => <div ref={setInlineHost} />, [setInlineHost]);
  return { composerMount, inlineComposerHost, setComposerSurface, alignSidebar };
}

let cachedRootRemPx: number | null = null;
let rootRemUsers = 0;
let stopObservingRootRem: (() => void) | null = null;
const rootRemListeners = new Set<() => void>();

function readRootRemPx(): number {
  if (cachedRootRemPx === null) {
    cachedRootRemPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  }
  return cachedRootRemPx;
}

function subscribeRootRemPx(onChange: () => void): () => void {
  if (rootRemUsers++ === 0 && typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(() => {
      cachedRootRemPx = null;
      for (const listener of rootRemListeners) listener();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-reading-text-size"],
    });
    stopObservingRootRem = () => {
      observer.disconnect();
      cachedRootRemPx = null;
    };
  }
  rootRemListeners.add(onChange);
  return () => {
    rootRemListeners.delete(onChange);
    if (--rootRemUsers === 0) {
      stopObservingRootRem?.();
      stopObservingRootRem = null;
      cachedRootRemPx = null;
    }
  };
}

export function usePromptNavigatorTrigger(conversationElement: HTMLElement | null) {
  const touchPromptSearch = useMediaQuery("(any-pointer: coarse)");
  const [narrowPromptRail, setNarrowPromptRail] = useState(false);
  useLayoutEffect(() => {
    if (touchPromptSearch || !conversationElement) {
      setNarrowPromptRail(false);
      return;
    }
    let lastWidth = 0;
    const measure = (width: number) => {
      if (width <= 0) return;
      lastWidth = width;
      const next = width <= 59 * readRootRemPx();
      setNarrowPromptRail((previous) => (previous === next ? previous : next));
    };
    const unsubscribeRem = subscribeRootRemPx(() => {
      if (lastWidth > 0) measure(lastWidth);
    });
    if (typeof ResizeObserver === "undefined") {
      measure(conversationElement.getBoundingClientRect().width);
      return unsubscribeRem;
    }
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(conversationElement);
    return () => {
      observer.disconnect();
      unsubscribeRem();
    };
  }, [conversationElement, touchPromptSearch]);
  return touchPromptSearch || narrowPromptRail;
}
