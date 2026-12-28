import {
  Columns2,
  FolderOpen,
  Grid2X2,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelLeft,
  PanelsTopLeft,
  Plus,
  Rows2,
  Terminal,
  X,
  type IconComponent,
} from "@/icons";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { ThreadThemeScene } from "@/components/thread/ThreadThemeScene";
import { isSessionTransitionActive } from "@/components/thread/session-transition";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverHint } from "@/components/ui/tooltip";
import { BlurMorph } from "@/components/ui/motion-primitives";
import {
  createWorkbenchLayoutGeometry,
  resizeHandleRatio,
  resizeHandleStyle,
  splitRatioBounds,
  type WorkbenchResizeHandle,
} from "@/components/workbench/workbench-layout";
import type { WorkbenchLayout } from "@/components/workbench/workbench-model";
import type { SessionHandle } from "@/lib/types";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/utils";

export interface WorkbenchPane {
  key: string;
  reactKey?: string;
  title: string;
  kind?: "conversation" | "files" | "terminal";
  handle?: SessionHandle | null;
}

interface AttachableWorkbenchTopic {
  key: string;
  title: string;
  projectName?: string;
  handle?: SessionHandle | null;
}

interface PaneRenderContext {
  active: boolean;
  multiplePanes: boolean;
  headerPortalTarget: HTMLElement | null | undefined;
  /** @deprecated Composers are inline. Remove this when App no longer reads it. */
  composerPortalTarget?: undefined;
  /** @deprecated Each composer sends only to its own conversation. */
  composerTargetControl?: undefined;
  navigationFrame: HTMLElement | null | undefined;
  headerActions: ReactNode;
}

interface PaneWorkbenchProps {
  panes: WorkbenchPane[];
  activePaneKey: string;
  layout: WorkbenchLayout;
  chrome?: boolean;
  hideHeaderHost?: boolean;
  /** When provided, keep pane actions in the workspace bar across focus changes. */
  actionsPortalTarget?: HTMLElement | null;
  showLayoutControl: boolean;
  addPaneDisabled?: boolean;
  addPaneDisabledLabel?: string;
  attachableTopics?: readonly AttachableWorkbenchTopic[];
  minimizedPaneKeys?: readonly string[];
  maximizedPaneKey?: string | null;
  onActivatePane: (key: string) => void;
  onRestorePane?: (key: string) => void;
  /** Toggle between a maximized pane and the tiled layout. */
  onMaximizePane?: (key: string) => void;
  onAddPane: () => void;
  onOpenFiles?: (another: boolean) => void;
  onOpenTerminal?: () => void;
  onAttachPane?: (key: string) => void;
  onDetachPane?: (key: string) => void;
  onLayoutChange: (layout: WorkbenchLayout) => void;
  onPaneOrderChange: (paneKeys: string[]) => void;
  splitRatios?: number[];
  onSplitRatiosChange?: (splitRatios: number[]) => void;
  renderPane: (pane: WorkbenchPane, context: PaneRenderContext) => ReactNode;
}

const LAYOUT_MOTION_DURATION_MS = 260;
const LAYOUT_MOTION_EASING = "cubic-bezier(0.2, 0, 0, 1)";
const EMPTY_SPLIT_RATIOS: number[] = [];
const EMPTY_PANE_KEYS: readonly string[] = [];
const IGNORE_SPLIT_RATIO_CHANGE = () => {};

const LAYOUT_CONTROLS: Array<{
  icon: IconComponent;
  layout: WorkbenchLayout;
  label: string;
}> = [
  { icon: Columns2, layout: "columns", label: "Columns" },
  { icon: Rows2, layout: "rows", label: "Rows" },
  { icon: Grid2X2, layout: "grid", label: "Grid" },
  { icon: PanelsTopLeft, layout: "bsp", label: "BSP" },
  { icon: PanelLeft, layout: "main-stack", label: "Main and stack" },
];

function isPaneAction(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest("[data-workbench-pane-action]") !== null;
}

function movePaneToSlot(
  paneKeys: readonly string[],
  paneKey: string,
  targetKey: string,
): string[] {
  const fromIndex = paneKeys.indexOf(paneKey);
  const targetIndex = paneKeys.indexOf(targetKey);
  if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) return [...paneKeys];
  const next = paneKeys.filter((key) => key !== paneKey);
  next.splice(targetIndex, 0, paneKey);
  return next;
}

function paneSlotAtPoint(
  rects: readonly DOMRect[],
  x: number,
  y: number,
): number | null {
  for (const [index, rect] of rects.entries()) {
    if (
      x >= rect.left
      && x <= rect.right
      && y >= rect.top
      && y <= rect.bottom
    ) return index;
  }
  return null;
}

interface PaneMeasurements {
  byKey: Map<string, DOMRect>;
  byElement: Map<HTMLElement, DOMRect>;
}

function animatePane(element: HTMLElement, before: DOMRect | undefined, after: DOMRect) {
  if (!before) {
    return element.animate([
      { opacity: 0, transform: "translate3d(14px, 0, 0) scale(0.988)" },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ], { duration: 200, easing: LAYOUT_MOTION_EASING, fill: "backwards" });
  }
  if (!before.width || !before.height) return;
  const x = before.left - after.left;
  const y = before.top - after.top;
  const sx = before.width / after.width;
  const sy = before.height / after.height;
  if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5 && Math.abs(sx - 1) < 0.008 && Math.abs(sy - 1) < 0.008) return;
  if (Math.abs(sx - 1) >= 0.04 || Math.abs(sy - 1) >= 0.04) {
    const rawCx = (before.left + before.width / 2) - (after.left + after.width / 2);
    const rawCy = (before.top + before.height / 2) - (after.top + after.height / 2);
    const cx = Math.max(-28, Math.min(28, rawCx * 0.12));
    const cy = Math.max(-20, Math.min(20, rawCy * 0.12));
    return element.animate([
      { opacity: 0.9, transform: `translate3d(${cx}px, ${cy}px, 0) scale(0.992)` },
      { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
    ], { duration: 200, easing: LAYOUT_MOTION_EASING });
  }
  if (Math.abs(x) >= 0.5 || Math.abs(y) >= 0.5) {
    return element.animate([
      { transform: `translate(${x}px, ${y}px) scale(1, 1)` },
      { transform: "translate(0, 0) scale(1, 1)" },
    ], { duration: LAYOUT_MOTION_DURATION_MS, easing: LAYOUT_MOTION_EASING });
  }
  return element.animate([
    { opacity: 0.92, transform: "scale(0.992)" },
    { opacity: 1, transform: "scale(1)" },
  ], { duration: 180, easing: LAYOUT_MOTION_EASING });
}

function paneInDirection(
  rects: ReadonlyMap<string, DOMRect>,
  paneKey: string,
  direction: "left" | "right" | "up" | "down",
): string | null {
  const source = rects.get(paneKey);
  if (!source) return null;
  const sourceX = source.left + source.width / 2;
  const sourceY = source.top + source.height / 2;
  let best: { key: string; score: number } | null = null;
  for (const [key, rect] of rects) {
    if (key === paneKey) continue;
    const deltaX = rect.left + rect.width / 2 - sourceX;
    const deltaY = rect.top + rect.height / 2 - sourceY;
    const primary = direction === "left"
      ? -deltaX
      : direction === "right"
        ? deltaX
        : direction === "up"
          ? -deltaY
          : deltaY;
    if (primary <= 1) continue;
    const cross = direction === "left" || direction === "right"
      ? Math.abs(deltaY)
      : Math.abs(deltaX);
    const score = primary + cross * 0.35;
    if (!best || score < best.score) best = { key, score };
  }
  return best?.key ?? null;
}

function HeaderIconButton({
  disabled,
  disabledLabel,
  icon: Icon,
  label,
  onClick,
}: {
  disabled?: boolean;
  disabledLabel?: string;
  icon: IconComponent;
  label: string;
  onClick?: () => void;
}) {
  return (
    <HoverHint content={disabled ? disabledLabel ?? label : label} side="bottom">
      <span className="inline-flex">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label={label}
          onClick={onClick}
          className="host-no-drag h-8 w-8 shrink-0 rounded-full text-muted-foreground/85 hover:text-foreground"
        >
          <Icon className="h-4 w-4" aria-hidden />
        </Button>
      </span>
    </HoverHint>
  );
}

export function PaneWorkbench({
  panes,
  activePaneKey,
  layout,
  chrome = true,
  hideHeaderHost = false,
  actionsPortalTarget,
  showLayoutControl,
  addPaneDisabled = false,
  addPaneDisabledLabel,
  attachableTopics,
  minimizedPaneKeys = EMPTY_PANE_KEYS,
  maximizedPaneKey,
  onActivatePane,
  onRestorePane = onActivatePane,
  onMaximizePane,
  onAddPane,
  onOpenFiles,
  onOpenTerminal,
  onAttachPane,
  onDetachPane,
  onLayoutChange,
  onPaneOrderChange,
  splitRatios = EMPTY_SPLIT_RATIOS,
  onSplitRatiosChange = IGNORE_SPLIT_RATIO_CHANGE,
  renderPane,
}: PaneWorkbenchProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery("(max-width: 767px)");
  const [headerPortalTarget, setHeaderPortalTarget] = useState<HTMLElement | null>(null);
  const [navigationFrame, setNavigationFrame] = useState<HTMLElement | null>(null);
  const suppressLayoutFocusRef = useRef(false);
  const suppressAddPaneFocusRef = useRef(false);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [gridWidth, setGridWidth] = useState(0);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || typeof ResizeObserver === "undefined") return;
    const syncWidth = () => setGridWidth(grid.clientWidth);
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(grid);
    return () => observer.disconnect();
  }, []);
  const paneRefs = useRef(new Map<string, HTMLElement>());
  const previousLayout = useRef<PaneMeasurements | null>(null);
  const animationsRef = useRef(new Map<string, Animation>());
  const sourceSplitRatiosKey = splitRatios.join("\u0000");
  const [previewSplitRatios, setPreviewSplitRatios] = useState(splitRatios);
  const previewSplitRatiosRef = useRef(splitRatios);
  const resizeGestureRef = useRef<{
    pointerId: number;
    handle: WorkbenchResizeHandle;
    changed: boolean;
  } | null>(null);
  const [resizingRatioIndex, setResizingRatioIndex] = useState<number | null>(null);
  const sourcePaneOrder = useMemo(
    () => panes.map((pane) => pane.key),
    [panes],
  );
  const sourcePaneOrderKey = sourcePaneOrder.join("\u0000");
  const [previewPaneKeys, setPreviewPaneKeys] = useState(sourcePaneOrder);
  const previewPaneKeysRef = useRef(sourcePaneOrder);
  const dragGestureRef = useRef<{
    pointerId: number;
    paneKey: string;
    startX: number;
    startY: number;
    slots: Map<string, DOMRect>;
    started: boolean;
  } | null>(null);
  const [draggingPaneKey, setDraggingPaneKey] = useState<string | null>(null);
  const orderedPanes = useMemo(() => {
    const byKey = new Map(panes.map((pane) => [pane.key, pane]));
    return [
      ...previewPaneKeys.map((key) => byKey.get(key)).filter(
        (pane): pane is WorkbenchPane => pane !== undefined,
      ),
      ...panes.filter((pane) => !previewPaneKeys.includes(pane.key)),
    ];
  }, [panes, previewPaneKeys]);
  const minimized = useMemo(() => new Set(chrome ? minimizedPaneKeys : undefined), [chrome, minimizedPaneKeys]);
  const unminimizedPanes = orderedPanes.filter((pane) => !minimized.has(pane.key));
  const availablePanes = unminimizedPanes.length ? unminimizedPanes : orderedPanes;
  const maximizedPane = chrome && !compact
    ? availablePanes.find((pane) => pane.key === maximizedPaneKey)
    : undefined;
  const preferredPane = availablePanes.find((pane) => pane.key === activePaneKey) ?? availablePanes[0];
  const displayedPanes = maximizedPane ? [maximizedPane]
    : compact && preferredPane ? [preferredPane]
      : availablePanes;
  const displayedPaneIndexes = new Map(displayedPanes.map((pane, index) => [pane.key, index]));
  const activePane = maximizedPane ?? preferredPane;
  const multiplePanes = displayedPanes.length > 1;
  const paneOrder = displayedPanes.map((pane) => pane.key).join("\u0000");

  useEffect(() => {
    if (dragGestureRef.current) return;
    previewPaneKeysRef.current = sourcePaneOrder;
    setPreviewPaneKeys(sourcePaneOrder);
  }, [sourcePaneOrder, sourcePaneOrderKey]);

  useLayoutEffect(() => {
    if (resizeGestureRef.current) return;
    previewSplitRatiosRef.current = splitRatios;
    setPreviewSplitRatios(splitRatios);
  }, [sourceSplitRatiosKey, splitRatios]);

  const measurePanes = useCallback((): PaneMeasurements => {
    const byKey = new Map<string, DOMRect>();
    const byElement = new Map<HTMLElement, DOMRect>();
    for (const [key, element] of paneRefs.current) {
      if (element.hidden) continue;
      const rect = element.getBoundingClientRect();
      byKey.set(key, rect);
      byElement.set(element, rect);
    }
    return { byKey, byElement };
  }, []);

  const captureLayout = useCallback(() => {
    previousLayout.current = measurePanes();
    for (const animation of animationsRef.current.values()) animation.cancel();
    animationsRef.current.clear();
  }, [measurePanes]);

  useLayoutEffect(() => {
    const previous = previousLayout.current;
    const continuesLayout = previous && [...paneRefs.current.keys()].some(key => previous.byKey.has(key));
    if (!continuesLayout) {
      for (const animation of animationsRef.current.values()) animation.cancel();
      animationsRef.current.clear();
    }
    const next = measurePanes();
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const inSessionTransition = isSessionTransitionActive();

    if (continuesLayout && !reduceMotion && !inSessionTransition && resizingRatioIndex === null) {
      for (const [key, nextRect] of next.byKey) {
        const element = paneRefs.current.get(key);
        if (!element || typeof element.animate !== "function") continue;
        const previousRect = previous.byKey.get(key) ?? previous.byElement.get(element);
        const animation = animatePane(element, previousRect, nextRect);
        if (!animation) continue;
        animationsRef.current.set(key, animation);
        animation.addEventListener("finish", () => {
          if (animationsRef.current.get(key) === animation) {
            animationsRef.current.delete(key);
          }
        }, { once: true });
      }
    }
    previousLayout.current = next;
  }, [activePaneKey, displayedPanes.length, layout, measurePanes, paneOrder, resizingRatioIndex]);

  useEffect(() => () => {
    for (const animation of animationsRef.current.values()) animation.cancel();
  }, []);

  const activatePane = useCallback((key: string, target: EventTarget | null) => {
    if (key === activePane?.key || isPaneAction(target)) return;
    captureLayout();
    onActivatePane(key);
  }, [activePane?.key, captureLayout, onActivatePane]);

  const applyPaneOrder = useCallback((paneKey: string, targetKey: string, visibleKeys: ReadonlyMap<string, DOMRect>) => {
    const order = previewPaneKeysRef.current;
    const visibleOrder = movePaneToSlot(order.filter((key) => visibleKeys.has(key)), paneKey, targetKey);
    let nextVisible = 0;
    const next = order.map((key) => visibleKeys.has(key) ? visibleOrder[nextVisible++] : key);
    if (next.every((key, index) => order[index] === key)) return;
    captureLayout();
    previewPaneKeysRef.current = next;
    setPreviewPaneKeys(next);
    onPaneOrderChange(next);
  }, [captureLayout, onPaneOrderChange]);

  const handleMovePointerDown = useCallback((
    paneKey: string,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (event.button !== 0 || !multiplePanes) return;
    dragGestureRef.current = {
      pointerId: event.pointerId,
      paneKey,
      startX: event.clientX,
      startY: event.clientY,
      slots: new Map(previewPaneKeysRef.current.flatMap((key) => {
        const pane = paneRefs.current.get(key);
        return pane && !pane.hidden ? [[key, pane.getBoundingClientRect()] as const] : [];
      })),
      started: false,
    };
    setDraggingPaneKey(paneKey);
  }, [multiplePanes]);

  const handleMovePointerMove = useCallback((event: globalThis.PointerEvent) => {
    const gesture = dragGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const distance = Math.hypot(
      event.clientX - gesture.startX,
      event.clientY - gesture.startY,
    );
    if (!gesture.started) {
      if (distance < 8) return;
      gesture.started = true;
    }
    event.preventDefault();
    const targetIndex = paneSlotAtPoint([...gesture.slots.values()], event.clientX, event.clientY);
    const visibleOrder = previewPaneKeysRef.current.filter((key) => gesture.slots.has(key));
    const targetKey = targetIndex === null ? undefined : visibleOrder[targetIndex];
    if (targetKey) applyPaneOrder(gesture.paneKey, targetKey, gesture.slots);
  }, [applyPaneOrder]);

  const finishMoveGesture = useCallback(() => {
    if (!dragGestureRef.current) return;
    dragGestureRef.current = null;
    setDraggingPaneKey(null);
  }, []);

  useEffect(() => {
    if (!draggingPaneKey) return;

    const handlePointerMove = (event: globalThis.PointerEvent) => {
      const gesture = dragGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      if ((event.buttons & 1) === 0) {
        finishMoveGesture();
        return;
      }
      handleMovePointerMove(event);
    };
    const handlePointerEnd = (event: globalThis.PointerEvent) => {
      if (dragGestureRef.current?.pointerId === event.pointerId) finishMoveGesture();
    };
    const root = document.documentElement;
    const previousCursor = root.style.cursor;
    root.style.cursor = "grabbing";
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    window.addEventListener("blur", finishMoveGesture);
    return () => {
      root.style.cursor = previousCursor;
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      window.removeEventListener("blur", finishMoveGesture);
    };
  }, [draggingPaneKey, finishMoveGesture, handleMovePointerMove]);

  const handleMoveKeyDown = useCallback((
    paneKey: string,
    event: KeyboardEvent<HTMLButtonElement>,
  ) => {
    const direction = (() => {
      switch (event.key) {
        case "ArrowLeft": return "left";
        case "ArrowRight": return "right";
        case "ArrowUp": return "up";
        case "ArrowDown": return "down";
        default: return null;
      }
    })();
    if (!direction) return;
    const visibleRects = measurePanes().byKey;
    const targetKey = paneInDirection(visibleRects, paneKey, direction);
    if (!targetKey) return;
    event.preventDefault();
    applyPaneOrder(paneKey, targetKey, visibleRects);
  }, [applyPaneOrder, measurePanes]);

  const MIN_COLUMN_WIDTH_PX = 360;
  const columnsConstrained = !compact
    && displayedPanes.length >= 3
    && gridWidth > 0
    && gridWidth < displayedPanes.length * MIN_COLUMN_WIDTH_PX;
  const effectiveLayout: WorkbenchLayout = layout === "columns" && columnsConstrained
    ? "grid"
    : layout;
  const layoutGeometry = useMemo(() => createWorkbenchLayoutGeometry(
    effectiveLayout,
    displayedPanes.length,
    previewSplitRatios,
  ), [displayedPanes.length, effectiveLayout, previewSplitRatios]);

  const handleResizePointerDown = useCallback((
    handle: WorkbenchResizeHandle,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (event.button !== 0 || compact) return;
    event.preventDefault();
    event.stopPropagation();
    previewSplitRatiosRef.current = layoutGeometry.splitRatios;
    setPreviewSplitRatios(layoutGeometry.splitRatios);
    resizeGestureRef.current = {
      pointerId: event.pointerId,
      handle,
      changed: false,
    };
    setResizingRatioIndex(handle.ratioIndex);
  }, [compact, layoutGeometry.splitRatios]);

  const handleResizePointerMove = useCallback((event: globalThis.PointerEvent) => {
    const gesture = resizeGestureRef.current;
    const grid = gridRef.current;
    if (!gesture || !grid || gesture.pointerId !== event.pointerId) return;
    const rect = grid.getBoundingClientRect();
    const axisExtent = gesture.handle.axis === "vertical" ? rect.width : rect.height;
    if (axisExtent <= 0) return;
    const normalizedPosition = gesture.handle.axis === "vertical"
      ? (event.clientX - rect.left) / rect.width
      : (event.clientY - rect.top) / rect.height;
    const ratio = resizeHandleRatio(gesture.handle, normalizedPosition, axisExtent);
    const current = previewSplitRatiosRef.current;
    if (Math.abs((current[gesture.handle.ratioIndex] ?? 0) - ratio) < 0.0001) return;
    event.preventDefault();
    const next = [...current];
    next[gesture.handle.ratioIndex] = ratio;
    gesture.changed = true;
    previewSplitRatiosRef.current = next;
    setPreviewSplitRatios(next);
  }, []);

  const finishResizeGesture = useCallback(() => {
    const gesture = resizeGestureRef.current;
    if (!gesture) return;
    resizeGestureRef.current = null;
    setResizingRatioIndex(null);
    if (gesture.changed) onSplitRatiosChange([...previewSplitRatiosRef.current]);
  }, [onSplitRatiosChange]);

  useEffect(() => {
    if (resizingRatioIndex === null) return;
    const handlePointerMove = (event: globalThis.PointerEvent) => {
      const gesture = resizeGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      if ((event.buttons & 1) === 0) {
        finishResizeGesture();
        return;
      }
      handleResizePointerMove(event);
    };
    const handlePointerEnd = (event: globalThis.PointerEvent) => {
      if (resizeGestureRef.current?.pointerId === event.pointerId) finishResizeGesture();
    };
    const root = document.documentElement;
    const previousCursor = root.style.cursor;
    const previousUserSelect = root.style.userSelect;
    root.style.cursor = resizeGestureRef.current?.handle.axis === "vertical"
      ? "col-resize"
      : "row-resize";
    root.style.userSelect = "none";
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    window.addEventListener("blur", finishResizeGesture);
    return () => {
      root.style.cursor = previousCursor;
      root.style.userSelect = previousUserSelect;
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      window.removeEventListener("blur", finishResizeGesture);
    };
  }, [finishResizeGesture, handleResizePointerMove, resizingRatioIndex]);

  const handleResizeKeyDown = useCallback((
    handle: WorkbenchResizeHandle,
    event: KeyboardEvent<HTMLButtonElement>,
  ) => {
    const decreasing = handle.axis === "vertical" ? event.key === "ArrowLeft" : event.key === "ArrowUp";
    const increasing = handle.axis === "vertical" ? event.key === "ArrowRight" : event.key === "ArrowDown";
    if (!decreasing && !increasing && event.key !== "Home" && event.key !== "End") return;
    const rect = gridRef.current?.getBoundingClientRect();
    const axisExtent = handle.axis === "vertical" ? rect?.width : rect?.height;
    const bounds = splitRatioBounds(handle, axisExtent && axisExtent > 0 ? axisExtent : 1000);
    const current = layoutGeometry.splitRatios[handle.ratioIndex] ?? 0.5;
    const step = event.shiftKey ? 0.1 : 0.03;
    const nextRatio = event.key === "Home"
      ? bounds.min
      : event.key === "End"
        ? bounds.max
        : Math.min(bounds.max, Math.max(bounds.min, current + (increasing ? step : -step)));
    event.preventDefault();
    const next = [...layoutGeometry.splitRatios];
    next[handle.ratioIndex] = nextRatio;
    previewSplitRatiosRef.current = next;
    setPreviewSplitRatios(next);
    onSplitRatiosChange(next);
  }, [layoutGeometry.splitRatios, onSplitRatiosChange]);

  const gridStyle = layoutGeometry.gridStyle;
  const currentLayout = LAYOUT_CONTROLS.find((control) => control.layout === effectiveLayout)
    ?? LAYOUT_CONTROLS[0];
  const filesPresent = orderedPanes.some((pane) => pane.kind === "files");
  const restorePanes = orderedPanes.filter((pane) => minimized.has(pane.key));
  const attachTopics = onAttachPane ? attachableTopics ?? [] : [];
  const terminalPresent = orderedPanes.some((pane) => pane.kind === "terminal");
  const addMenuDisabled = addPaneDisabled && !(onOpenFiles && filesPresent) && !(onOpenTerminal && terminalPresent);
  const menuClassName = "zen-no-scrollbar max-h-[min(var(--radix-dropdown-menu-content-available-height),22rem)] w-64";
  const headerActions = chrome ? (
    <div data-workbench-pane-action className="host-no-drag order-last flex min-w-0 items-center gap-0.5">
      {compact && orderedPanes.length > 1 ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("workbench.paneSwitcher", { defaultValue: "Switch pane" })}
              className="host-no-drag h-8 w-8 shrink-0 rounded-full text-muted-foreground/85 hover:text-foreground"
            >
              <PanelsTopLeft className="h-4 w-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className={menuClassName}>
            <DropdownMenuRadioGroup
              value={activePane?.key}
              onValueChange={(key) => {
                if (key === activePane?.key) return;
                captureLayout();
                if (minimized.has(key)) onRestorePane(key);
                else onActivatePane(key);
              }}
            >
              {orderedPanes.map((pane) => {
                const Icon = pane.kind === "files" ? FolderOpen : pane.kind === "terminal" ? Terminal : MessageSquare;
                return (
                  <DropdownMenuRadioItem key={pane.key} value={pane.key} className="gap-2">
                    <Icon aria-hidden />
                    <span className="min-w-0 truncate">{pane.title}</span>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {!compact && showLayoutControl && !maximizedPane ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("workbench.layout", {
                defaultValue: "Pane layout",
              })}
              className="host-no-drag h-8 w-8 rounded-full text-muted-foreground/85 hover:text-foreground"
            >
              <BlurMorph contentKey={currentLayout.layout} variant="icon" className="h-4 w-4">
                <currentLayout.icon className="h-4 w-4" aria-hidden />
              </BlurMorph>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            onCloseAutoFocus={(event) => {
              if (suppressLayoutFocusRef.current) {
                suppressLayoutFocusRef.current = false;
                event.preventDefault();
              }
            }}
          >
            <DropdownMenuRadioGroup
              value={effectiveLayout}
              onValueChange={(value) => {
                const next = value as WorkbenchLayout;
                suppressLayoutFocusRef.current = true;
                if (next === layout) return;
                captureLayout();
                onLayoutChange(next);
              }}
            >
              {LAYOUT_CONTROLS.map((control) => {
                const constrained = control.layout === "columns" && columnsConstrained;
                return (
                  <DropdownMenuRadioItem
                    key={control.layout}
                    value={control.layout}
                    disabled={constrained}
                    className="gap-2"
                  >
                    <control.icon aria-hidden />
                    <span className="min-w-0 flex-1">
                      {t(`workbench.layouts.${control.layout}`, {
                        defaultValue: control.label,
                      })}
                    </span>
                    {constrained ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground/75">
                        {t("workbench.layouts.columnsConstrained", {
                          defaultValue: "Needs wider window",
                        })}
                      </span>
                    ) : null}
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {!addMenuDisabled ? (
        <DropdownMenu modal={false}>
          <HoverHint content={t("workbench.addPane", { defaultValue: "Add pane" })} side="bottom">
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="workbench-add-pane-trigger"
                aria-label={t("workbench.addPane", { defaultValue: "Add pane" })}
                className="host-no-drag h-8 w-8 shrink-0 rounded-full text-muted-foreground/85 hover:text-foreground"
              >
                <Plus className="h-4 w-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </HoverHint>
          <DropdownMenuContent
            align="end"
            className={menuClassName}
            onCloseAutoFocus={(event) => {
              if (suppressAddPaneFocusRef.current) {
                suppressAddPaneFocusRef.current = false;
                event.preventDefault();
              }
            }}
          >
            <DropdownMenuItem
              disabled={addPaneDisabled}
              data-testid="workbench-add-blank-pane"
              onSelect={() => {
                suppressAddPaneFocusRef.current = true;
                captureLayout();
                onAddPane();
              }}
            >
              <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t("workbench.newConversation", { defaultValue: "New conversation" })}</span>
            </DropdownMenuItem>
            {onOpenFiles ? (
              <>
                <DropdownMenuItem onSelect={() => {
                  captureLayout();
                  onOpenFiles(false);
                }}>
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span>{t("previewTabs.files", { defaultValue: "Files" })}</span>
                </DropdownMenuItem>
                {filesPresent ? (
                  <DropdownMenuItem disabled={addPaneDisabled} onSelect={() => {
                    captureLayout();
                    onOpenFiles(true);
                  }}>
                    <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span>{t("workbench.openAnotherFilesPane", { defaultValue: "Open another Files pane" })}</span>
                  </DropdownMenuItem>
                ) : null}
              </>
            ) : null}
            {onOpenTerminal ? (
              <DropdownMenuItem disabled={addPaneDisabled && !terminalPresent} onSelect={() => {
                captureLayout();
                onOpenTerminal();
              }}>
                <Terminal className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span>{t("workbench.terminal")}</span>
              </DropdownMenuItem>
            ) : null}
            {addPaneDisabled && addPaneDisabledLabel ? (
              <DropdownMenuLabel>{addPaneDisabledLabel}</DropdownMenuLabel>
            ) : null}
            {attachTopics.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground/80">
                  {t("workbench.attachExisting", { defaultValue: "Add existing topic" })}
                </DropdownMenuLabel>
                {attachTopics.map((topic) => (
                  <DropdownMenuItem
                    key={topic.key}
                    disabled={addPaneDisabled}
                    data-testid={`workbench-attach-topic-${topic.key}`}
                    onSelect={() => {
                      suppressAddPaneFocusRef.current = true;
                      captureLayout();
                      onAttachPane?.(topic.key);
                    }}
                    className="justify-between gap-2"
                  >
                    <span className="min-w-0 flex-1 truncate">{topic.title}</span>
                    {topic.projectName ? (
                      <span className="max-w-[5.5rem] shrink-0 truncate text-[11px] text-muted-foreground/65">
                        {topic.projectName}
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <HeaderIconButton
          disabled
          disabledLabel={addPaneDisabledLabel}
          icon={Plus}
          label={t("workbench.addPane", { defaultValue: "Add pane" })}
        />
      )}
      {!compact && restorePanes.length > 0 ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("workbench.minimizedPanes", { defaultValue: "Minimized panes" })}
              className="host-no-drag h-8 w-8 shrink-0 rounded-full text-muted-foreground/85 hover:text-foreground"
            >
              <PanelsTopLeft className="h-4 w-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={menuClassName}>
            {restorePanes.map((pane) => (
              <DropdownMenuItem key={pane.key} onSelect={() => {
                captureLayout();
                onRestorePane(pane.key);
              }}>
                <span className="min-w-0 truncate">
                  {t("workbench.restorePaneNamed", { defaultValue: "Restore {{title}} pane", title: pane.title })}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {!compact && activePane && (maximizedPane || multiplePanes) && onMaximizePane ? (
        <HeaderIconButton
          icon={maximizedPane ? Minimize2 : Maximize2}
          label={maximizedPane
            ? t("workbench.restorePaneLayout", { defaultValue: "Restore pane layout" })
            : t("workbench.maximizePaneNamed", { defaultValue: "Maximize {{title}} pane", title: activePane.title })}
          onClick={() => {
            captureLayout();
            onMaximizePane(activePane.key);
          }}
        />
      ) : null}
      {activePane && onDetachPane && (activePane.kind === "files" || showLayoutControl || orderedPanes.length > 1) ? (
        <HeaderIconButton
          icon={X}
          label={t("workbench.closePaneNamed", { defaultValue: "Close {{title}} pane", title: activePane.title })}
          onClick={() => {
            captureLayout();
            onDetachPane(activePane.key);
          }}
        />
      ) : null}
    </div>
  ) : null;

  return (
    <section
      ref={setNavigationFrame}
      data-theme-surface
      data-thread-art={multiplePanes ? "reading" : undefined}
      aria-label={t("workbench.aria", { defaultValue: "Conversation workbench" })}
      className={cn(
        "thread-workspace relative flex h-full min-h-0 flex-col overflow-hidden bg-background",
        chrome && multiplePanes && "[--thread-header-position:relative]",
      )}
    >
        {multiplePanes && <ThreadThemeScene reading />}
        {chrome && !hideHeaderHost ? (
          <header className="pointer-events-none inset-x-0 top-0 z-30 shrink-0 [position:var(--thread-header-position,absolute)]">
            <div
              ref={setHeaderPortalTarget}
              data-testid="workbench-header-host"
            />
          </header>
        ) : null}
        {actionsPortalTarget && headerActions ? createPortal(headerActions, actionsPortalTarget) : null}
        <div className={cn(
          "workbench-body relative z-0 min-h-0 flex-1",
          multiplePanes && "workbench-split-clear",
        )}>
          <div
            ref={gridRef}
            data-theme-surface
            data-testid="pane-grid"
            data-layout={layout}
            data-effective-layout={effectiveLayout}
            className={cn(
              "grid h-full min-h-0 min-w-0 overflow-hidden bg-background",
              chrome && multiplePanes && "gap-px",
            )}
            style={gridStyle}
          >
            {/* On desktop keep shelved panes mounted in their keyed positions to preserve local state.
                Compact grids still have only one pane, using the existing draft store on switches. */}
            {(compact ? orderedPanes.filter(pane => pane.kind === "terminal" || displayedPaneIndexes.has(pane.key)) : orderedPanes).map((pane) => {
              const index = displayedPaneIndexes.get(pane.key);
              const visible = index !== undefined;
              const active = pane.key === activePane?.key;

              return (
                <section
                  key={pane.reactKey ?? pane.key}
                  ref={(element) => {
                    if (element) paneRefs.current.set(pane.key, element);
                    else paneRefs.current.delete(pane.key);
                  }}
                  aria-label={pane.title}
                  hidden={!visible}
                  data-theme-surface
                  data-active={active ? "true" : "false"}
                  data-dragging={draggingPaneKey === pane.key ? "true" : undefined}
                  data-testid={`workbench-pane-${pane.key}`}
                  onPointerDownCapture={(event) => activatePane(pane.key, event.target)}
                  onFocusCapture={(event) => activatePane(pane.key, event.target)}
                  className={cn(
                    "workbench-pane relative min-h-0 min-w-0 overflow-hidden bg-background",
                    visible && "flex",
                    chrome && multiplePanes && "shadow-[1px_0,0_1px] shadow-border/[0.55] transition-[background-color,scale] duration-200 motion-reduce:transition-none",
                    chrome && multiplePanes && !active
                      && "bg-foreground/[0.024] dark:bg-black/[0.16] [&>:not([data-workbench-move-handle])]:opacity-[0.76] hover:[&>:not([data-workbench-move-handle])]:opacity-95 [&>:not([data-workbench-move-handle])]:transition-opacity [&>:not([data-workbench-move-handle])]:duration-200",
                  )}
                  style={index === undefined ? undefined : layoutGeometry.paneStyles[index]}
                >
                  {renderPane(pane, {
                    active,
                    multiplePanes,
                    headerPortalTarget: chrome && !hideHeaderHost && multiplePanes ? headerPortalTarget : undefined,
                    navigationFrame: visible && !multiplePanes ? navigationFrame : undefined,
                    headerActions: active && actionsPortalTarget === undefined ? headerActions : null,
                  })}
                  {chrome && visible && multiplePanes ? (
                    <HoverHint
                      enabled={active}
                      side="top"
                      content={t("workbench.movePaneHint", {
                        defaultValue: "Drag to move, or use the arrow keys.",
                      })}
                    >
                        <button
                          type="button"
                          tabIndex={active ? 0 : -1}
                          aria-hidden={active ? undefined : true}
                          aria-label={active ? t("workbench.movePane", {
                            defaultValue: "Move {{title}} pane",
                            title: pane.title,
                          }) : undefined}
                          aria-keyshortcuts={active ? "ArrowLeft ArrowRight ArrowUp ArrowDown" : undefined}
                          data-workbench-pane-action
                          data-workbench-move-handle
                          data-testid={`pane-move-handle-${pane.key}`}
                          onPointerDown={(event) => handleMovePointerDown(pane.key, event)}
                          onKeyDown={(event) => handleMoveKeyDown(pane.key, event)}
                          className={cn(
                            "group/handle host-no-drag absolute bottom-0 left-1/2 z-30 flex h-6 w-12 -translate-x-1/2 touch-none items-center justify-center rounded-full",
                            "cursor-grab focus-visible:outline-none active:cursor-grabbing",
                            "transition-opacity duration-100 motion-reduce:transition-none",
                            active ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
                          )}
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "h-[3px] w-9 rounded-full bg-foreground/35 transition-[width,height,opacity,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                              "group-focus-visible/handle:h-[5px] group-focus-visible/handle:w-11 group-focus-visible/handle:bg-foreground/70",
                              draggingPaneKey === pane.key
                                ? "w-11 bg-foreground/65"
                                : "group-hover/handle:w-11 group-hover/handle:bg-foreground/50",
                            )}
                          />
                        </button>
                    </HoverHint>
                  ) : null}
                </section>
              );
            })}
          </div>
          {chrome && multiplePanes ? layoutGeometry.resizeHandles.map(
            (handle, index) => {
              const ratio = layoutGeometry.splitRatios[handle.ratioIndex] ?? 0.5;
              const vertical = handle.axis === "vertical";
              const bounds = splitRatioBounds(handle, 1000);
              return (
                <button
                  key={`${handle.axis}-${handle.ratioIndex}`}
                  type="button"
                  role="separator"
                  aria-orientation={handle.axis}
                  aria-label={t("workbench.resizePaneBoundary", {
                    defaultValue: "Resize pane boundary {{index}}",
                    index: index + 1,
                  })}
                  aria-valuemin={Math.round(bounds.min * 100)}
                  aria-valuemax={Math.round(bounds.max * 100)}
                  aria-valuenow={Math.round(ratio * 100)}
                  aria-keyshortcuts={vertical
                    ? "ArrowLeft ArrowRight Home End"
                    : "ArrowUp ArrowDown Home End"}
                  data-workbench-pane-action
                  data-workbench-resize-handle={handle.ratioIndex}
                  onPointerDown={(event) => handleResizePointerDown(handle, event)}
                  onKeyDown={(event) => handleResizeKeyDown(handle, event)}
                  className={cn(
                    "group host-no-drag absolute z-20 touch-none border-0 bg-transparent p-0 focus-visible:outline-none",
                    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                    vertical ? "w-3 cursor-col-resize" : "h-3 cursor-row-resize",
                  )}
                  style={resizeHandleStyle(handle)}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "pointer-events-none absolute bg-transparent transition-[background-color,width,height] duration-150 motion-reduce:transition-none",
                      "group-hover:bg-foreground/20 group-focus-visible:bg-foreground/25",
                      resizingRatioIndex === handle.ratioIndex && "bg-foreground/35",
                      vertical
                        ? cn(
                            "inset-y-0 left-1/2 -translate-x-1/2",
                            resizingRatioIndex === handle.ratioIndex
                              ? "w-0.5"
                              : "w-px group-hover:w-0.5 group-focus-visible:w-0.5",
                          )
                        : cn(
                            "inset-x-0 top-1/2 -translate-y-1/2",
                            resizingRatioIndex === handle.ratioIndex
                              ? "h-0.5"
                              : "h-px group-hover:h-0.5 group-focus-visible:h-0.5",
                          ),
                    )}
                  />
                  <span
                    aria-hidden
                    className={cn(
                      "pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/40 transition-[opacity,transform,background-color] duration-150 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                      vertical ? "h-8 w-[3px]" : "h-[3px] w-8",
                      resizingRatioIndex === handle.ratioIndex
                        ? "scale-100 bg-foreground/60 opacity-100"
                        : "opacity-0 motion-safe:scale-75 group-hover:opacity-100 motion-safe:group-hover:scale-100 group-focus-visible:opacity-100 motion-safe:group-focus-visible:scale-100",
                    )}
                  />
                </button>
              );
            },
          ) : null}
        </div>
    </section>
  );
}
