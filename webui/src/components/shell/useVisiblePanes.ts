import { useMemo } from "react";
import { MAX_WORKBENCH_PANES, type WorkbenchState } from "@/components/workbench/workbench-model";
import type { ChatSummary } from "@/lib/types";
import type { WorkbenchTabState } from "@/lib/types";

interface VisiblePanesOptions {
  activeKey: string | null;
  workbenchState: WorkbenchState;
  nativeSessionKeys: Set<string>;
  temporaryChatActive: boolean;
  activeSession: ChatSummary | null;
  temporarySessions: Record<string, ChatSummary>;
  activeTabState: WorkbenchTabState | null;
  openingPaneKey: string | null;
  sessionsByKey: Map<string, ChatSummary>;
  titleForSession: (session: ChatSummary) => string;
  headerTitle: string;
  filesTitle: string;
  isFilesPane: (key: string) => boolean;
  terminalPane?: { key: string; title: string };
  terminalFocused?: boolean;
}

export function useVisiblePanes({
  activeKey, workbenchState, nativeSessionKeys, temporaryChatActive, activeSession, temporarySessions,
  activeTabState, openingPaneKey, sessionsByKey, titleForSession, headerTitle, filesTitle, isFilesPane,
  terminalPane, terminalFocused,
}: VisiblePanesOptions) {
  const workbenchPaneSessions = useMemo(() => (activeTabState?.layoutPaneKeys ?? [])
    .flatMap(key => nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : temporarySessions[key] ?? []), [activeTabState, nativeSessionKeys, sessionsByKey, temporarySessions]);
  const paneChromeEnabled = Boolean(activeKey && activeTabState && (isFilesPane(activeKey) || activeSession)
    && (!temporaryChatActive || activeTabState.paneKeys.some(isFilesPane)));
  const activeTabVisible = Boolean(
    activeTabState
    && (activeTabState.explicit || activeTabState.paneKeys.length > 1),
  );
  const renderedWorkbenchPanes = useMemo(() => {
    if (paneChromeEnabled && activeTabState) {
      // Number duplicate explorers by membership so their labels survive layout reordering.
      const filesKeys = activeTabState.paneKeys.filter(isFilesPane);
      return activeTabState.layoutPaneKeys.flatMap((key): import("@/components/workbench/PaneWorkbench").WorkbenchPane[] => {
        if (terminalPane?.key === key) return [{ ...terminalPane, kind: "terminal" }];
        if (isFilesPane(key)) {
          const title = filesKeys.length > 1 ? `${filesTitle} ${filesKeys.indexOf(key) + 1}` : filesTitle;
          return [{ key, kind: "files", title }];
        }
        const session = workbenchPaneSessions.find((item) => item.key === key)
          ?? (activeSession?.key === key ? activeSession : null);
        if (!session) return [];
        return [{
          key, kind: "conversation",
          reactKey: key !== openingPaneKey && key === activeTabState.paneKeys[0] ? "tab-root" : `pane:${key}`,
          title: titleForSession(session), handle: session.handle,
        }];
      });
    }
    return [{
      key: activeKey ?? "new-topic",
      reactKey: activeKey && activeKey === openingPaneKey ? `pane:${activeKey}` : "tab-root",
      title: headerTitle,
      handle: activeSession?.handle ?? null,
    }];
  }, [
    activeKey,
    activeSession,
    activeTabState,
    filesTitle,
    isFilesPane,
    openingPaneKey,
    headerTitle,
    paneChromeEnabled,
    terminalPane,
    titleForSession,
    workbenchPaneSessions,
  ]);
  const renderedActivePaneKey = (terminalFocused && terminalPane ? terminalPane.key : activeKey) ?? renderedWorkbenchPanes[0].key;
  const renderedWorkbenchLayout = paneChromeEnabled && activeTabState
    ? activeTabState.layout
    : "columns";
  const renderedWorkbenchSplitRatios = paneChromeEnabled && activeTabState
    ? activeTabState.splitRatios
    : [];
  const paneGroups = useMemo(() => Object.fromEntries(Object.entries(workbenchState.tabs).flatMap(([tabKey, tab]) => {
    const panes = tab.paneKeys.flatMap(key => nativeSessionKeys.has(key) ? sessionsByKey.get(key) ?? [] : []);
    if (!panes.length && !tab.paneKeys.some(isFilesPane)) return [];
    return [[tabKey, { tabKey, title: tab.title ?? (panes.length ? titleForSession(panes[0]) : filesTitle), panes,
      visible: tab.explicit || tab.paneKeys.length > 1 }] as const];
  })), [filesTitle, isFilesPane, nativeSessionKeys, sessionsByKey, titleForSession, workbenchState.tabs]);
  const activePaneLimitReached = Boolean(
    activeTabState && activeTabState.paneKeys.length >= MAX_WORKBENCH_PANES,
  );

  return {
    workbenchPaneSessions, paneChromeEnabled, activeTabVisible, renderedWorkbenchPanes,
    renderedActivePaneKey, renderedWorkbenchLayout, renderedWorkbenchSplitRatios, paneGroups,
    activePaneLimitReached,
  };
}
