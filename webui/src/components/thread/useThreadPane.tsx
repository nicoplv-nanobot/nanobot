import { Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { FileActionsProvider } from "@/components/file-actions-context";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { useFilePreviewState, type FilePreviewState, type FilePreviewStore } from "@/hooks/useFilePreviewState";
import { useFilePreviewResize } from "@/hooks/useFilePreviewResize";
import { hasAnyOverlayMounted } from "@/lib/dom-overlays";
import { lazyWithPreload } from "@/lib/lazy-with-preload";
import { useClient } from "@/providers/ClientProvider";
import { useThreadFiles } from "./useThreadFiles";

const FilePreviewPanel = lazyWithPreload(() =>
  import("@/components/FilePreviewPanel").then(({ FilePreviewPanel: component }) => ({ default: component })),
);
const PreviewPane = lazyWithPreload(() =>
  import("@/components/PreviewPane").then(({ PreviewPane: component }) => ({ default: component })),
);

export function preloadThreadPreviewPane(): Promise<void[]> {
  return Promise.all([FilePreviewPanel.preload(), PreviewPane.preload()]);
}

const FILE_PREVIEW_CLOSE_ANIMATION_MS = 320;

interface ThreadPaneOptions {
  previewSessionKey: string | null;
  chatId: string | null;
  temporary: boolean;
  filePreviewStore?: FilePreviewStore;
  onOpenWorkspaceFile?: (path: string) => void;
  multiplePanes: boolean;
  headerActive: boolean;
}

export function useThreadPane({
  previewSessionKey, chatId, temporary, filePreviewStore, onOpenWorkspaceFile, multiplePanes, headerActive,
}: ThreadPaneOptions) {
  const { token } = useClient();
  const { fileActions, filePreviews } = useThreadFiles({ previewSessionKey, chatId, temporary });
  const shellRef = useRef<HTMLElement | null>(null);
  const [submittedViewportTurn, setSubmittedViewportTurn] = useState<{ chatId: string; turnId: string } | null>(null);
  const panelId = useId();
  // Leave the legacy store untouched when the workbench owns the reader.
  const legacyPreviewKey = onOpenWorkspaceFile ? null : previewSessionKey;
  const { state: previewState, openFile, resolveFile, selectTab, closeTab, closeAll, showPreview, hidePreview, setWidth: setFilePreviewWidth } =
    useFilePreviewState(legacyPreviewKey, filePreviewStore);
  const [contextSidebarOpen, setContextSidebarOpen] = useState(false);
  const [subagentSidebarOpen, setSubagentSidebarOpen] = useState(false);
  const [subagentDismissToken, setSubagentDismissToken] = useState(0);
  useLayoutEffect(() => {
    if (multiplePanes || !previewSessionKey) setContextSidebarOpen(false);
    if (!previewSessionKey) setSubagentSidebarOpen(false);
  }, [multiplePanes, previewSessionKey]);
  const [contextSidebarHost, setContextSidebarHost] = useState<HTMLElement | null>(null);
  const setSidebarHost = useCallback((node: HTMLElement | null) => { shellRef.current = node; setContextSidebarHost(node); }, []);
  const [closingPreview, setClosingPreview] = useState<{ key: string; state: FilePreviewState } | null>(null);
  const filePreviewClosing = closingPreview?.key === legacyPreviewKey;
  const visiblePreview = filePreviewClosing ? closingPreview.state : previewState;
  // The panel is displayed from visibility, not from having an active tab:
  // an open panel with no files shows the empty state. Context/subagent
  // details temporarily occupy the same slot without clearing the tabs.
  const slotOccupied = contextSidebarOpen || subagentSidebarOpen;
  const activePreview = slotOccupied ? undefined : visiblePreview.tabs.find((tab) => tab.id === visiblePreview.activeId);
  const previewOpen = filePreviewClosing || (!slotOccupied && previewState.visible);
  const sidebarOpen = previewOpen || contextSidebarOpen || subagentSidebarOpen;
  const { width: filePreviewWidth, panelRef: previewPanelRef, startResize: handleFilePreviewResizeStart, cancelResize: cancelPreviewResize } = useFilePreviewResize(
    shellRef, previewOpen, previewState.width, setFilePreviewWidth,
  );
  const filePreviewCloseTimerRef = useRef<number | null>(null);

  useEffect(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
  }, [cancelPreviewResize, legacyPreviewKey]);

  useEffect(() => {
    setSubmittedViewportTurn(null);
  }, [previewSessionKey]);

  useEffect(() => {
    return () => {
      if (filePreviewCloseTimerRef.current !== null) {
        window.clearTimeout(filePreviewCloseTimerRef.current);
      }
    };
  }, []);

  const handleCloseFilePreview = useCallback(() => {
    if (!legacyPreviewKey || !previewState.visible || filePreviewClosing) return;
    cancelPreviewResize();
    setClosingPreview({ key: legacyPreviewKey, state: previewState });
    hidePreview();
    filePreviewCloseTimerRef.current = window.setTimeout(() => {
      filePreviewCloseTimerRef.current = null;
      setClosingPreview(null);
    }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
  }, [cancelPreviewResize, legacyPreviewKey, filePreviewClosing, previewState, hidePreview]);

  const cancelPreviewClose = useCallback(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
  }, [cancelPreviewResize]);

  const toggleSidePanel = useCallback(() => {
    if (!legacyPreviewKey) return;
    if (previewState.visible) handleCloseFilePreview();
    else { cancelPreviewClose(); showPreview(); }
  }, [legacyPreviewKey, previewState.visible, handleCloseFilePreview, cancelPreviewClose, showPreview]);

  const openLegacyFilePreview = useCallback((path: string) => {
    setContextSidebarOpen(false);
    setSubagentSidebarOpen(false);
    setSubagentDismissToken((token) => token + 1);
    cancelPreviewClose();
    openFile(path);
  }, [cancelPreviewClose, openFile]);

  const handleContextSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      if (legacyPreviewKey) cancelPreviewClose();
      setSubagentSidebarOpen(false);
      setSubagentDismissToken((token) => token + 1);
    }
    setContextSidebarOpen(open);
  }, [cancelPreviewClose, legacyPreviewKey]);

  const handleSubagentSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      setContextSidebarOpen(false);
      if (legacyPreviewKey) cancelPreviewClose();
    }
    setSubagentSidebarOpen(open);
  }, [cancelPreviewClose, legacyPreviewKey]);

  const handleClosePreviewTab = useCallback((id: string) => {
    // Closing a tab never hides the panel: the last tab yields the empty state.
    cancelPreviewResize();
    closeTab(id);
  }, [cancelPreviewResize, closeTab]);

  const openLegacyFilePreviewRef = useRef(openLegacyFilePreview);
  openLegacyFilePreviewRef.current = openLegacyFilePreview;
  const openLegacyFile = useCallback((path: string) => openLegacyFilePreviewRef.current(path), []);
  const openFilePreview = onOpenWorkspaceFile ?? openLegacyFile;
  const handleOpenFilePreview = onOpenWorkspaceFile ?? openLegacyFilePreview;

  useEffect(() => {
    if (!previewOpen || !headerActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (hasAnyOverlayMounted()) return;
      event.preventDefault();
      handleCloseFilePreview();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewOpen, headerActive, handleCloseFilePreview]);

  const previewPane = previewOpen && legacyPreviewKey ? (
    <ToastProvider key={legacyPreviewKey} scopeKey={legacyPreviewKey}>
      <FileActionsProvider value={fileActions}>
        <Suspense fallback={null}>
          <PreviewPane
            panelId={panelId}
            tabs={visiblePreview.tabs}
            activeId={activePreview?.id ?? null}
            width={filePreviewWidth}
            isClosing={filePreviewClosing}
            onSelect={selectTab}
            onCloseTab={handleClosePreviewTab}
            onCloseAll={closeAll}
            panelRef={previewPanelRef}
            onResizeStart={handleFilePreviewResizeStart}
          >
            {activePreview ? <>
              <LocalToastViewport surface="preview" />
              <FilePreviewPanel
                key={activePreview.id}
                sessionKey={legacyPreviewKey}
                path={activePreview.value}
                token={token}
                loadPreview={filePreviews.load}
                initialPreview={filePreviews.peek(activePreview.value)}
                onOpenFilePreview={openFilePreview}
                onResolvePath={resolveFile}
                readerStore={filePreviewStore}
              />
            </> : null}
          </PreviewPane>
        </Suspense>
      </FileActionsProvider>
    </ToastProvider>
  ) : null;

  return {
    shellRef, setSidebarHost, contextSidebarHost, sidebarOpen,
    contextSidebarOpen, handleContextSidebarOpenChange,
    subagentDismissToken, handleSubagentSidebarOpenChange,
    previewOpen, previewVisible: previewState.visible, panelId, toggleSidePanel,
    previewPane, fileActions, openFilePreview, handleOpenFilePreview,
    submittedViewportTurn, setSubmittedViewportTurn,
  };
}
