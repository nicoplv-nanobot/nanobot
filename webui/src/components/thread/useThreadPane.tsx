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
  multiplePanes: boolean;
  headerActive: boolean;
}

export function useThreadPane({
  previewSessionKey, chatId, temporary, filePreviewStore, multiplePanes, headerActive,
}: ThreadPaneOptions) {
  const { token } = useClient();
  const { fileActions, filePreviews } = useThreadFiles({ previewSessionKey, chatId, temporary });
  const shellRef = useRef<HTMLElement | null>(null);
  const [submittedViewportTurn, setSubmittedViewportTurn] = useState<{ chatId: string; turnId: string } | null>(null);
  const panelId = useId();
  const { state: previewState, openFile, resolveFile, selectTab, closeTab, closeAll, showPreview, hidePreview, setWidth: setFilePreviewWidth } =
    useFilePreviewState(previewSessionKey, filePreviewStore);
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
  const filePreviewClosing = closingPreview?.key === previewSessionKey;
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
    setSubmittedViewportTurn(null);
  }, [cancelPreviewResize, previewSessionKey]);

  useEffect(() => {
    return () => {
      if (filePreviewCloseTimerRef.current !== null) {
        window.clearTimeout(filePreviewCloseTimerRef.current);
      }
    };
  }, []);

  const handleCloseFilePreview = useCallback(() => {
    if (!previewSessionKey || !previewState.visible || filePreviewClosing) return;
    cancelPreviewResize();
    setClosingPreview({ key: previewSessionKey, state: previewState });
    hidePreview();
    filePreviewCloseTimerRef.current = window.setTimeout(() => {
      filePreviewCloseTimerRef.current = null;
      setClosingPreview(null);
    }, FILE_PREVIEW_CLOSE_ANIMATION_MS);
  }, [cancelPreviewResize, previewSessionKey, filePreviewClosing, previewState, hidePreview]);

  const cancelPreviewClose = useCallback(() => {
    cancelPreviewResize();
    if (filePreviewCloseTimerRef.current !== null) {
      window.clearTimeout(filePreviewCloseTimerRef.current);
      filePreviewCloseTimerRef.current = null;
    }
    setClosingPreview(null);
  }, [cancelPreviewResize]);

  const toggleSidePanel = useCallback(() => {
    if (!previewSessionKey) return;
    if (previewState.visible) handleCloseFilePreview();
    else { cancelPreviewClose(); showPreview(); }
  }, [previewSessionKey, previewState.visible, handleCloseFilePreview, cancelPreviewClose, showPreview]);

  const handleOpenFilePreview = useCallback((path: string) => {
    setContextSidebarOpen(false);
    setSubagentSidebarOpen(false);
    setSubagentDismissToken((token) => token + 1);
    cancelPreviewClose();
    openFile(path);
  }, [cancelPreviewClose, openFile]);

  const handleContextSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      cancelPreviewClose();
      setSubagentSidebarOpen(false);
      setSubagentDismissToken((token) => token + 1);
    }
    setContextSidebarOpen(open);
  }, [cancelPreviewClose]);

  const handleSubagentSidebarOpenChange = useCallback((open: boolean) => {
    if (open) {
      setContextSidebarOpen(false);
      cancelPreviewClose();
    }
    setSubagentSidebarOpen(open);
  }, [cancelPreviewClose]);

  const handleClosePreviewTab = useCallback((id: string) => {
    // Closing a tab never hides the panel: the last tab yields the empty state.
    cancelPreviewResize();
    closeTab(id);
  }, [cancelPreviewResize, closeTab]);

  const openFilePreviewRef = useRef(handleOpenFilePreview);
  openFilePreviewRef.current = handleOpenFilePreview;
  const openFilePreview = useCallback((path: string) => openFilePreviewRef.current(path), []);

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

  const previewPane = previewOpen && previewSessionKey ? (
    <ToastProvider key={previewSessionKey} scopeKey={previewSessionKey}>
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
                sessionKey={previewSessionKey}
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
