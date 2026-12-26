import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, FolderOpen, RefreshCw } from "@/icons";
import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { FileReferenceIcon, fileKindForPath } from "@/components/FileReferenceChip";
import { PreviewPane } from "@/components/PreviewPane";
import { FileActionsProvider } from "@/components/file-actions-context";
import { useThreadFiles } from "@/components/thread/useThreadFiles";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { useFilePreviewState, type FilePreviewStore, type PreviewTab, type WorkspaceFileSource } from "@/hooks/useFilePreviewState";
import type { ProjectFileList } from "@/lib/endpoints/previews";
import { useClient } from "@/providers/ClientProvider";
import "./files-pane.css";

type LoadDirectory = (path: string, signal?: AbortSignal) => Promise<ProjectFileList>;

function Directory({ path, expanded, setExpanded, load, onOpen, revision }: {
  path: string;
  expanded: ReadonlySet<string>;
  setExpanded: (path: string) => void;
  load: LoadDirectory;
  onOpen: (path: string) => void;
  revision: number;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<{ list?: ProjectFileList; error?: boolean }>({});
  useEffect(() => {
    const request = new AbortController();
    setState({});
    void load(path, request.signal).then(list => {
      if (!request.signal.aborted) setState({ list });
    }, () => {
      if (!request.signal.aborted) setState({ error: true });
    });
    return () => request.abort();
  }, [load, path, revision]);
  if (state.error) return <p className="px-2 py-1 text-xs text-muted-foreground" role="status">{t("filesPane.unavailable")}</p>;
  if (!state.list) return <p className="px-2 py-1 text-xs text-muted-foreground" role="status">{t("chat.loading")}</p>;
  return <>
    {!state.list.entries.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("filesPane.emptyDirectory")}</p>}
    <ul className="min-w-0">
      {state.list.entries.map(entry => {
        const folder = entry.kind === "directory";
        const open = folder && expanded.has(entry.path);
        return <li key={entry.path} className="min-w-0">
          <button type="button" title={entry.name} aria-expanded={folder ? open : undefined}
            onClick={() => folder ? setExpanded(entry.path) : onOpen(entry.path)}
            className="flex min-h-8 w-full min-w-0 items-center gap-1.5 rounded px-2 text-start text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            {folder ? <>
              <ChevronRight className={`h-3 w-3 shrink-0 ${open ? "rotate-90" : ""}`} aria-hidden />
              <FolderOpen className="h-4 w-4 shrink-0" aria-hidden />
            </> : <FileReferenceIcon kind={fileKindForPath(entry.path)} className="ms-3 h-4 w-4 shrink-0" />}
            <span className="truncate">{entry.name}</span>
          </button>
          {open && <div className="ms-3 border-s border-border/60 ps-1">
            <Directory path={entry.path} expanded={expanded} setExpanded={setExpanded} load={load} onOpen={onOpen} revision={revision} />
          </div>}
        </li>;
      })}
    </ul>
    {state.list.truncated && <p className="px-2 py-1 text-xs text-muted-foreground" role="status">{t("filesPane.truncated")}</p>}
  </>;
}

function ProjectTree({ source, onOpen }: { source: WorkspaceFileSource; onOpen: (path: string) => void }) {
  const { t } = useTranslation();
  const { loadDirectory } = useThreadFiles({ previewSessionKey: source.sessionKey, chatId: source.chatId, temporary: source.temporary, rootPath: source.rootPath });
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (path: string) => setExpanded(current => {
    const next = new Set(current);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });
  if (source.temporary) return <p className="px-2 py-1 text-xs text-muted-foreground">{t("filesPane.temporaryListing")}</p>;
  return <>
    <button type="button" aria-label={t("filesPane.refresh")} title={t("filesPane.refresh")}
      className="files-pane-refresh rounded p-1.5 text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => setRevision(value => value + 1)}><RefreshCw className="h-4 w-4" aria-hidden /></button>
    <div className="min-h-0 overflow-auto px-1 pb-2">
      <Directory path="." expanded={expanded} setExpanded={toggle} load={loadDirectory} onOpen={onOpen} revision={revision} />
    </div>
  </>;
}

function FileScope({ source, children }: { source: WorkspaceFileSource; children: React.ReactNode }) {
  const { fileActions } = useThreadFiles({ previewSessionKey: source.sessionKey, chatId: source.chatId, temporary: source.temporary, rootPath: source.rootPath });
  return <FileActionsProvider value={fileActions}>{children}</FileActionsProvider>;
}

function FileReader({ paneKey, tab, source, store, onOpen }: {
  paneKey: string; tab: PreviewTab; source: WorkspaceFileSource; store: FilePreviewStore; onOpen: (path: string) => void;
}) {
  const { getToken } = useClient();
  const { filePreviews, fileActions } = useThreadFiles({ previewSessionKey: source.sessionKey, chatId: source.chatId, temporary: source.temporary, rootPath: source.rootPath });
  return <FileActionsProvider value={fileActions}>
    <FilePreviewPanel sessionKey={source.sessionKey} path={tab.value} token={getToken()}
      loadPreview={filePreviews.load} initialPreview={filePreviews.peek(tab.value)} onOpenFilePreview={onOpen}
      readerStore={store} readerPaneKey={paneKey} readerTabId={tab.id}
      onResolvePath={(path, canonicalPath) => store.resolveFile(paneKey, path, canonicalPath, tab.source)} />
  </FileActionsProvider>;
}

export function FilesPane({ paneKey, store, sources, active, onOpenFile }: {
  paneKey: string;
  store: FilePreviewStore;
  sources: WorkspaceFileSource[];
  active: boolean;
  onClosePane?: () => void;
  onOpenFile: (path: string, source: WorkspaceFileSource) => void;
}) {
  const { t } = useTranslation();
  const { state, selectTab, closeTab } = useFilePreviewState(paneKey, store);
  const findSource = (tab?: PreviewTab) => sources.find(source => source.sessionKey === tab?.source?.sessionKey && source.scopeKey === tab?.source?.scopeKey);
  const tabs = state.tabs.filter(tab => findSource(tab));
  const activeTab = tabs.find(tab => tab.id === state.activeId);
  const activeSource = findSource(activeTab);
  const [projectOverride, setProjectOverride] = useState<string>();
  const [treeVisible, setTreeVisible] = useState(true);
  const [treeForTab, setTreeForTab] = useState<string | null>(null);
  const [visited, setVisited] = useState<string[]>([]);
  const treeRef = useRef<HTMLDivElement>(null);
  const projects = [...new Map(sources.map(source => [source.scopeKey, source] as const).reverse()).values()].reverse();
  const project = projects.find(source => source.scopeKey === projectOverride) ?? activeSource ?? sources[0];
  const compactReader = Boolean(activeTab && treeForTab !== activeTab.id);
  useEffect(() => {
    for (const tab of state.tabs) {
      if (!sources.some(source => source.sessionKey === tab.source?.sessionKey && source.scopeKey === tab.source?.scopeKey)) closeTab(tab.id);
    }
  }, [closeTab, sources, state.tabs]);
  useEffect(() => {
    if (!project || visited.includes(project.scopeKey)) return;
    setVisited(current => [...current, project.scopeKey]);
  }, [project, visited]);
  const browse = () => {
    setTreeVisible(true);
    setTreeForTab(activeTab?.id ?? null);
    requestAnimationFrame(() => treeRef.current?.focus({ preventScroll: true }));
  };
  const activateFile = (id: string) => {
    setProjectOverride(undefined);
    setTreeForTab(null);
    selectTab(id);
  };
  return <ToastProvider scopeKey={paneKey}>
    <div data-testid="files-pane" data-active={active} className="files-pane flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t("previewTabs.files")}>
      <LocalToastViewport surface="preview" />
      <div className="files-pane-layout" data-tree-visible={treeVisible} data-compact-reader={compactReader}>
        <div ref={treeRef} tabIndex={-1} className="files-pane-tree min-w-0 flex-col overflow-hidden border-border" aria-label={t("filesPane.projectFiles")}>
          <div className="flex min-h-9 min-w-0 items-center gap-1 px-2 pe-9 text-sm">
            {project && projects.length > 1 ? <select aria-label={t("filesPane.projectFiles")} value={project.scopeKey}
              className="min-w-0 flex-1 truncate rounded bg-transparent py-1" onChange={event => setProjectOverride(event.target.value)}>
              {projects.map(source => <option key={source.scopeKey} value={source.scopeKey}>{source.projectName || t("filesPane.projectFiles")}</option>)}
            </select> : <span className="min-w-0 truncate font-medium" title={project?.rootPath}>{project?.projectName || t("filesPane.projectFiles")}</span>}
            {activeTab && <button type="button" className="files-pane-tree-return rounded px-1 hover:bg-muted" onClick={() => setTreeForTab(null)}>{t("filesPane.showReader")}</button>}
          </div>
          {project ? [...new Set([...visited, project.scopeKey])].map(scopeKey => {
            const source = projects.find(item => item.scopeKey === scopeKey);
            if (!source) return null;
            return <div key={scopeKey} hidden={project.scopeKey !== scopeKey} className="min-h-0 flex-1 flex-col aria-hidden:hidden">
              <ProjectTree source={source} onOpen={path => { setProjectOverride(undefined); setTreeForTab(null); onOpenFile(path, source); }} />
            </div>;
          }) : <p className="px-2 py-1 text-xs text-muted-foreground" role="status">{t("filesPane.unavailable")}</p>}
        </div>
        <div className="files-pane-reader min-h-0 min-w-0 flex-col overflow-hidden">
          <button type="button" className="files-pane-tree-back items-center gap-1 px-2 py-1 text-sm hover:bg-muted" onClick={browse}>
            <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden />{t("filesPane.projectFiles")}
          </button>
          <button type="button" className="files-pane-tree-toggle self-start px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
            aria-expanded={treeVisible} onClick={() => setTreeVisible(value => !value)}>{t("filesPane.projectFiles")}</button>
          <PreviewPane docked tabs={tabs} activeId={activeTab?.id ?? null} onSelect={activateFile}
            onCloseTab={closeTab} onCloseAll={() => store.closeAll(paneKey)}
            tabProjectName={tab => tabs.some(other => other.source?.scopeKey !== tab.source?.scopeKey) ? tab.source?.projectName : undefined}
            wrapTab={(tab, item) => { const source = findSource(tab); return source ? <FileScope source={source}>{item}</FileScope> : item; }}>
            {activeTab && activeSource && <FileReader key={activeTab.id} paneKey={paneKey} tab={activeTab} source={activeSource} store={store}
              onOpen={path => { setProjectOverride(undefined); setTreeForTab(null); onOpenFile(path, activeSource); }} />}
          </PreviewPane>
        </div>
      </div>
    </div>
  </ToastProvider>;
}
