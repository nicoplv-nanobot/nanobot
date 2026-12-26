import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MutableRefObject, type PointerEvent, type ReactNode, type Ref } from "react";
import { SidebarPanel, SidebarPanelActionsContext } from "@/components/ui/sidebar-panel";
import { X } from "@/icons";
import { useTranslation } from "react-i18next";
import { FileReferenceIcon, fileKindForPath, splitFilePath } from "@/components/FileReferenceChip";
import { FileActions } from "@/components/FileActions";
import { SidebarSelectionHighlight, SIDEBAR_SELECTION_ITEM_CLASS } from "@/components/SidebarSelectionHighlight";
import {
  FILE_PREVIEW_MAX_WIDTH,
  FILE_PREVIEW_MIN_WIDTH,
  getFilePreviewResizeController,
} from "@/hooks/useFilePreviewResize";
import type { PreviewTab } from "@/hooks/useFilePreviewState";
import { cn } from "@/lib/utils";
import { sidePanelSurfaceClassName } from "@/components/ui/floating-surface";

const NARROW_OVERLAY_BREAKPOINT_PX = 780;
const KEYBOARD_RESIZE_STEP_PX = 24;
const KEYBOARD_RESIZE_LARGE_STEP_PX = 80;

export function PreviewPane({
  tabs,
  activeId,
  width = FILE_PREVIEW_MIN_WIDTH,
  minWidth,
  maxWidth,
  isClosing = false,
  onSelect,
  onCloseTab,
  onCloseAll,
  panelRef,
  onResizeStart,
  onResizeWidth,
  panelId,
  docked = false,
  dockedHeaderStart,
  tabProjectName,
  wrapTab,
  children,
}: {
  tabs: PreviewTab[];
  /** Null when the panel is open with no files: the empty state renders
   * instead of a tablist or tabpanel. */
  activeId: string | null;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  isClosing?: boolean;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseAll: () => void;
  panelRef?: Ref<HTMLElement>;
  onResizeStart?: (event: PointerEvent<HTMLButtonElement>) => void;
  onResizeWidth?: (width: number) => void;
  panelId?: string;
  docked?: boolean;
  dockedHeaderStart?: ReactNode;
  tabProjectName?: (tab: PreviewTab) => string | undefined;
  wrapTab?: (tab: PreviewTab, item: ReactNode) => ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const localId = useId();
  const id = panelId ?? localId;
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const tabList = useRef<HTMLDivElement>(null);
  const panelBodyRef = useRef<HTMLDivElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  const activeTab = activeId ? tabs.find((tab) => tab.id === activeId) : undefined;
  const localPanelRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<string | null | undefined>(undefined);
  const openerRef = useRef<HTMLElement | null | undefined>(undefined);
  if (!docked && openerRef.current === undefined) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  const restoredFocusRef = useRef(false);
  const prevIsClosingRef = useRef(isClosing);

  const setPanelRef = useCallback((node: HTMLElement | null) => {
    localPanelRef.current = node;
    if (typeof panelRef === "function") panelRef(node);
    else if (panelRef) (panelRef as MutableRefObject<HTMLElement | null>).current = node;
  }, [panelRef]);

  const restoreOpenerFocus = useCallback(() => {
    if (restoredFocusRef.current) return;
    const opener = openerRef.current;
    if (!opener || !opener.isConnected) return;
    if (typeof getComputedStyle === "function" && getComputedStyle(opener).visibility === "hidden") return;
    const active = document.activeElement;
    const focusInsideOrLost = !active || active === document.body || Boolean(localPanelRef.current?.contains(active));
    if (!focusInsideOrLost) return;
    opener.focus({ preventScroll: true });
    if (document.activeElement === opener) {
      restoredFocusRef.current = true;
    }
  }, []);

  useLayoutEffect(() => {
    if (docked) return;
    const wasClosing = prevIsClosingRef.current;
    prevIsClosingRef.current = isClosing;
    if (isClosing) {
      restoreOpenerFocus();
    } else {
      if (wasClosing) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active !== document.body && !localPanelRef.current?.contains(active)) {
          openerRef.current = active;
        }
      }
      restoredFocusRef.current = false;
    }
  }, [docked, isClosing, restoreOpenerFocus]);

  useEffect(() => {
    if (!docked) return restoreOpenerFocus;
  }, [docked, restoreOpenerFocus]);

  useEffect(() => {
    if (docked || isClosing) return;
    const pane = localPanelRef.current;
    const parentWidth = pane?.parentElement?.getBoundingClientRect().width ?? 0;
    const layoutWidth = parentWidth > 0 ? parentWidth : window.innerWidth;
    const opener = openerRef.current;
    const openerHidden = Boolean(
      opener
      && typeof getComputedStyle === "function"
      && getComputedStyle(opener).visibility === "hidden",
    );
    const isNarrowOverlay = (layoutWidth > 0 && layoutWidth < NARROW_OVERLAY_BREAKPOINT_PX) || openerHidden;
    if (!isNarrowOverlay) return;
    if (pane?.contains(document.activeElement)) return;
    const focusTarget = activeId ? buttons.current.get(activeId) ?? panelBodyRef.current : emptyRef.current;
    focusTarget?.focus({ preventScroll: true });
  }, [activeId, docked, isClosing]);

  const resizeController = !docked && onResizeStart ? getFilePreviewResizeController(onResizeStart) : undefined;
  const resolvedMinWidth = minWidth ?? resizeController?.minWidth ?? FILE_PREVIEW_MIN_WIDTH;
  const resolvedMaxWidth = maxWidth ?? resizeController?.getMaxWidth() ?? FILE_PREVIEW_MAX_WIDTH;
  const applyResizeWidth = onResizeWidth ?? resizeController?.setWidth;
  useEffect(() => {
    const revealActiveTab = () => {
      if (!activeId) return;
      buttons.current.get(activeId)?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    revealActiveTab();
    if (pendingFocus.current !== undefined) {
      if (pendingFocus.current) buttons.current.get(pendingFocus.current)?.focus();
      else if (docked && !emptyRef.current?.closest("[hidden]")) emptyRef.current?.focus();
      pendingFocus.current = undefined;
    }
    if (!tabList.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealActiveTab);
    observer.observe(tabList.current);
    return () => observer.disconnect();
  }, [activeId, docked, tabs]);
  const closeTab = (tab: PreviewTab, index: number) => {
    const remaining = tabs.filter((item) => item.id !== tab.id);
    pendingFocus.current = tab.id === activeId
      ? remaining[Math.min(index, remaining.length - 1)]?.id ?? null : activeId;
    onCloseTab(tab.id);
  };
  const header = tabs.length ? <>
        <div ref={tabList} role="tablist" aria-label={t("previewTabs.title")} className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <SidebarSelectionHighlight activeId={activeId} scope="preview-tabs" targetSelector="[data-preview-tab-active]"
            className="relative isolate flex w-max min-w-full items-center gap-1"
            highlightClassName="rounded-none rounded-t-2xl">
          {tabs.map((tab, index) => {
            const selected = tab.id === activeId;
            const name = splitFilePath(tab.value).name;
            const project = tabProjectName?.(tab);
            const item = <div key={tab.id} role="presentation" data-preview-tab-active={selected ? "" : undefined}
              className={cn(SIDEBAR_SELECTION_ITEM_CLASS, "group flex min-h-8 max-w-56 shrink-0 items-center rounded-t-2xl", selected ? "text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground")}>
              <button type="button" role="tab" id={`${id}-tab-${index}`} aria-selected={selected} aria-controls={`${id}-panel`}
                tabIndex={selected ? 0 : -1} title={tab.value}
                ref={(node) => { if (node) buttons.current.set(tab.id, node); else buttons.current.delete(tab.id); }}
                onClick={() => onSelect(tab.id)}
                onKeyDown={(event) => {
                  let next: number;
                  if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
                  else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
                  else if (event.key === "Home") next = 0;
                  else if (event.key === "End") next = tabs.length - 1;
                  else if (event.key === "Delete") { event.preventDefault(); closeTab(tab, index); return; }
                  else return;
                  event.preventDefault();
                  onSelect(tabs[next].id);
                  buttons.current.get(tabs[next].id)?.focus();
                }}
                className="touch-target flex h-8 min-w-0 items-center gap-1.5 rounded-t-2xl pl-2.5 pr-1.5 text-[12.5px] font-medium leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
                  <FileReferenceIcon kind={fileKindForPath(tab.value)} className="size-3.5" />
                </span>
                <span className="truncate">{name}{project ? ` (${project})` : ""}</span>
              </button>
              <button type="button" tabIndex={selected ? 0 : -1} aria-label={t("previewTabs.closeTab", { name })} title={t("previewTabs.closeTab", { name })}
                onClick={() => closeTab(tab, index)}
                className={cn("touch-target preview-tab-close mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-compact text-muted-foreground transition-[color,opacity,transform] duration-150 hover:text-foreground motion-safe:active:scale-90 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", !selected && "sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100")}>
                <X className="size-3" aria-hidden />
              </button>
            </div>;
            const actions = <FileActions path={tab.value} className="shrink-0" onCloseAll={onCloseAll}>{item}</FileActions>;
            return <Fragment key={tab.id}>{wrapTab ? wrapTab(tab, actions) : actions}</Fragment>;
          })}
          </SidebarSelectionHighlight>
        </div>
      </> : <h2 className="px-1 text-sm font-medium text-foreground">{t("previewTabs.emptyTitle")}</h2>;
  const resize = <button
        type="button"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("filePreview.resize")}
        aria-valuemin={resolvedMinWidth}
        aria-valuemax={resolvedMaxWidth}
        aria-valuenow={Math.round(width)}
        aria-keyshortcuts="ArrowLeft ArrowRight Home End"
        onPointerDown={onResizeStart}
        onKeyDown={(event) => {
          if (!applyResizeWidth || event.ctrlKey || event.metaKey || event.altKey) return;
          const step = event.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP_PX : KEYBOARD_RESIZE_STEP_PX;
          let nextWidth: number;
          if (event.key === "ArrowLeft") nextWidth = width + step;
          else if (event.key === "ArrowRight") nextWidth = width - step;
          else if (event.key === "Home") nextWidth = resolvedMinWidth;
          else if (event.key === "End") nextWidth = resolvedMaxWidth;
          else return;
          event.preventDefault();
          applyResizeWidth(Math.min(Math.max(nextWidth, resolvedMinWidth), resolvedMaxWidth));
        }}
        className="file-preview-resize group absolute inset-y-0 left-0 z-20 hidden w-2 cursor-col-resize touch-none justify-start focus-visible:outline-none [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:inset-y-0 [@media(pointer:coarse)]:before:-left-5 [@media(pointer:coarse)]:before:w-11 [@media(pointer:coarse)]:before:content-['']"
      >
        <span aria-hidden className="h-full w-px bg-foreground/25 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
      </button>;
  const body = activeTab ? <div ref={panelBodyRef} role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tabs.findIndex((tab) => tab.id === activeId)}`} tabIndex={0}
        className="relative flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        {children}
      </div> : <div ref={emptyRef} data-testid="preview-empty" tabIndex={0} aria-label={t("previewTabs.emptyTitle")}
        className="relative flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <p className="text-sm text-muted-foreground">{t("previewTabs.empty")}</p>
      </div>;
  if (docked) return <section ref={setPanelRef} id={id} aria-label={t("previewTabs.title")} data-testid="preview-pane" data-file-preview-panel
    className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <div className="flex min-h-9 min-w-0 shrink-0 items-center gap-1 border-b border-border/40 px-2">
      {dockedHeaderStart}{header}<div ref={setActionsHost} className="shrink-0" />
    </div>
    <SidebarPanelActionsContext.Provider value={actionsHost}>{body}</SidebarPanelActionsContext.Provider>
  </section>;
  return <SidebarPanel ref={setPanelRef} id={id} aria-label={t("previewTabs.title")} data-testid="preview-pane" data-file-preview-panel
    width={width} isClosing={isClosing} contentClassName={sidePanelSurfaceClassName} header={header}>
    {resize}{body}
  </SidebarPanel>;
}
