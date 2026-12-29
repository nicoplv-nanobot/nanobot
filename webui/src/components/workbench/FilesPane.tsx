import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, FolderOpen, PanelLeft, RefreshCw } from "@/icons";
import { FilePreviewPanel } from "@/components/FilePreviewPanel";
import { FileReferenceIcon, fileKindForPath } from "@/components/FileReferenceChip";
import { PreviewPane } from "@/components/PreviewPane";
import { FileActionsProvider } from "@/components/file-actions-context";
import { useThreadFiles } from "@/components/thread/useThreadFiles";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import { useFilePreviewState, type FilePreviewStore, type PreviewTab, type WorkspaceFileSource } from "@/hooks/useFilePreviewState";
import { fetchSharedFileRoots, type ProjectFileList, type SharedFileRoots } from "@/lib/endpoints/previews";
import { sameWorkspacePath, workspaceRelativePath } from "@/lib/workspace";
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

function ProjectTree({ source, path, revision, onOpen }: { source: WorkspaceFileSource; path: string; revision: number; onOpen: (path: string) => void }) {
  const { loadDirectory } = useThreadFiles({ previewSessionKey: source.sessionKey, chatId: source.chatId, temporary: source.temporary, rootPath: source.rootPath, sharedRoot: source.sharedRoot });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = (path: string) => setExpanded(current => {
    const next = new Set(current);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });
  return <Directory path={path} expanded={expanded} setExpanded={toggle} load={loadDirectory} onOpen={onOpen} revision={revision} />;
}

function FileScope({ source, children }: { source: WorkspaceFileSource; children: React.ReactNode }) {
  const { fileActions } = useThreadFiles({ previewSessionKey: source.sessionKey, chatId: source.chatId, temporary: source.temporary, rootPath: source.rootPath, sharedRoot: source.sharedRoot });
  return <FileActionsProvider value={fileActions}>{children}</FileActionsProvider>;
}

function FileReader({ paneKey, tab, source, store, onOpen }: {
  paneKey: string; tab: PreviewTab; source: WorkspaceFileSource; store: FilePreviewStore; onOpen: (path: string) => void;
}) {
  const { getToken } = useClient();
  const { filePreviews, fileActions } = useThreadFiles({ previewSessionKey: source.sessionKey, chatId: source.chatId, temporary: source.temporary, rootPath: source.rootPath, sharedRoot: source.sharedRoot });
  return <FileActionsProvider value={fileActions}>
    <FilePreviewPanel sessionKey={source.sessionKey} path={tab.value} token={getToken()}
      loadPreview={filePreviews.load} initialPreview={filePreviews.peek(tab.value)} onOpenFilePreview={onOpen}
      readerStore={store} readerPaneKey={paneKey} readerTabId={tab.id}
      onResolvePath={(path, canonicalPath) => store.resolveFile(paneKey, path, canonicalPath, tab.source)} />
  </FileActionsProvider>;
}

export function FilesPane({ paneKey, store, sources, active, onOpenFile, onActiveProjectChange }: {
  paneKey: string;
  store: FilePreviewStore;
  sources: WorkspaceFileSource[];
  active: boolean;
  onOpenFile: (path: string, source: WorkspaceFileSource) => void;
  onActiveProjectChange: (paneKey: string, sessionKey: string | null) => void;
}) {
  const { t } = useTranslation();
  const { getToken } = useClient();
  const [roots, setRoots] = useState<SharedFileRoots | null>(null);
  const [rootsError, setRootsError] = useState(false);
  const [rootsRevision, setRootsRevision] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    void fetchSharedFileRoots(getToken(), request.signal).then(result => {
      if (!request.signal.aborted) { setRoots(result); setRootsError(false); }
    }, () => {
      if (!request.signal.aborted) setRootsError(true);
    });
    return () => request.abort();
  }, [getToken, rootsRevision]);
  const sharedSources = (["projects", "workspace"] as const).flatMap((sharedRoot): WorkspaceFileSource[] => {
    const rootPath = roots?.[sharedRoot];
    if (!rootPath) return [];
    return [{ sharedRoot, rootPath, sessionKey: `files-root:${sharedRoot}`, chatId: "", temporary: false,
      scopeKey: JSON.stringify([sharedRoot, rootPath]), projectName: t(`filesPane.${sharedRoot}`) }];
  });
  const allSources = [...sharedSources, ...sources];
  const { state, selectTab, closeTab } = useFilePreviewState(paneKey, store);
  const findSource = (tab?: PreviewTab) => allSources.find(source => source.sessionKey === tab?.source?.sessionKey && source.scopeKey === tab?.source?.scopeKey);
  const tabs = state.tabs.filter(tab => findSource(tab));
  const activeTab = tabs.find(tab => tab.id === state.activeId);
  const activeSource = findSource(activeTab);
  const [treeOverride, setTreeOverride] = useState<{ scopeKey: string; origin?: string; path: string }>();
  const [treeVisible, setTreeVisible] = useState(true);
  const [treeForTab, setTreeForTab] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<Record<string, number>>({});
  const treeId = useId();
  const treeRef = useRef<HTMLDivElement>(null);
  const showTreeRef = useRef<HTMLButtonElement>(null);
  const origin = sources[0];
  const context = activeSource ?? origin;
  const sharedFor = (source?: WorkspaceFileSource) => source?.sharedRoot ? source :
    sharedSources.find(root => root.sharedRoot === "workspace" && sameWorkspacePath(source?.rootPath, root.rootPath)) ??
    sharedSources.find(root => source && workspaceRelativePath(source.rootPath, root.rootPath) !== undefined);
  const scopedProjects = roots && !roots.shared_mode ? sources.filter(source => !sharedFor(source)) : [];
  const projects = [...sharedSources, ...new Map(scopedProjects.map(source => [source.scopeKey, source] as const).reverse()).values()];
  const override = treeOverride?.origin === origin?.scopeKey ? treeOverride : undefined;
  const project = projects.find(source => source.scopeKey === override?.scopeKey) ?? sharedFor(context) ?? (roots && !roots.shared_mode ? context : undefined)
    ?? sharedSources.find(source => source.sharedRoot === "workspace") ?? sharedSources[0];
  const treePath = project && (project.scopeKey === override?.scopeKey ? override.path
    : project.sharedRoot && context ? workspaceRelativePath(context.rootPath, project.rootPath) ?? "." : ".");
  const projectSessionKey = project && (project.sharedRoot
    ? sources.find(source => sameWorkspacePath(source.rootPath, treePath === "." ? project.rootPath : `${project.rootPath}/${treePath}`))?.sessionKey
    : project.sessionKey) || null;
  useEffect(() => {
    if (active) onActiveProjectChange(paneKey, projectSessionKey);
  }, [active, onActiveProjectChange, paneKey, projectSessionKey]);
  const compactReader = Boolean(activeTab && treeForTab !== activeTab.id);
  useEffect(() => {
    for (const tab of state.tabs) {
      if (tab.source?.sharedRoot) continue;
      if (!sources.some(source => source.sessionKey === tab.source?.sessionKey && source.scopeKey === tab.source?.scopeKey)) closeTab(tab.id);
    }
  }, [closeTab, sources, state.tabs]);
  const treeButtonClass = "shrink-0 rounded p-1.5 text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring";
  const toggleTree = (show: boolean) => {
    setTreeVisible(show);
    setTreeForTab(show ? activeTab?.id ?? null : null);
    const target = show ? treeRef : showTreeRef;
    requestAnimationFrame(() => target.current?.focus({ preventScroll: true }));
  };
  const activateFile = (id: string) => {
    setTreeOverride(undefined);
    setTreeForTab(null);
    selectTab(id);
  };
  return <ToastProvider scopeKey={paneKey}>
    <div data-testid="files-pane" data-active={active} className="files-pane flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t("previewTabs.files")}>
      <LocalToastViewport surface="preview" />
      <div className="files-pane-layout" data-tree-visible={treeVisible} data-compact-reader={compactReader}>
        <div id={treeId} ref={treeRef} tabIndex={-1} className="files-pane-tree min-w-0 flex-col overflow-hidden border-border" aria-label={t("filesPane.projectFiles")}>
          <div className="flex min-h-9 min-w-0 shrink-0 items-center gap-1 border-b border-border/40 px-2 text-sm">
            {project && projects.length > 1 ? <select aria-label={t("filesPane.projectFiles")} value={project.scopeKey}
              className="min-w-0 flex-1 truncate rounded bg-transparent py-1"
              onChange={event => setTreeOverride({ scopeKey: event.target.value, origin: origin?.scopeKey, path: "." })}>
              {projects.map(source => <option key={source.scopeKey} value={source.scopeKey}>{source.projectName || t("filesPane.projectFiles")}</option>)}
            </select> : <span className="min-w-0 flex-1 truncate font-medium" title={project?.rootPath}>{project?.projectName}</span>}
            <button type="button" className={treeButtonClass} aria-label={t("filesPane.refresh")} title={t("filesPane.refresh")}
              onClick={() => {
                setRootsRevision(current => current + 1);
                if (project) setRevisions(current => ({ ...current, [project.scopeKey]: (current[project.scopeKey] ?? 0) + 1 }));
              }}>
              <RefreshCw className="h-4 w-4" aria-hidden />
            </button>
            <button type="button" className={treeButtonClass} aria-controls={treeId} aria-expanded
              aria-label={t("filesPane.hideTree")} title={t("filesPane.hideTree")} onClick={() => toggleTree(false)}>
              <PanelLeft className="h-4 w-4" aria-hidden />
            </button>
          </div>
          {roots === null && !rootsError ? <p className="px-2 py-1 text-xs text-muted-foreground" role="status">{t("chat.loading")}</p>
            : project && treePath ? <div className="min-h-0 flex-1 overflow-auto px-1 pb-2">
              {treePath !== "." && <nav aria-label={t("workspace.navigation.breadcrumb")} className="flex min-w-0 items-center gap-1 px-2 py-1 text-xs">
                <button type="button" className="shrink-0 rounded px-1 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setTreeOverride({ scopeKey: project.scopeKey, origin: origin?.scopeKey, path: "." })}>{project.projectName}</button>
                <ChevronRight className="h-3 w-3 shrink-0" aria-hidden /><span className="truncate" title={treePath}>{treePath}</span>
              </nav>}
              <ProjectTree key={JSON.stringify([project.scopeKey, treePath])} source={project} path={treePath} revision={revisions[project.scopeKey] ?? 0}
                onOpen={path => {
                  setTreeOverride({ scopeKey: project.scopeKey, origin: origin?.scopeKey, path: treePath });
                  setTreeForTab(null);
                  onOpenFile(path, project);
                }} />
            </div> : <p className="px-2 py-1 text-xs text-muted-foreground" role="status">{t("filesPane.unavailable")}</p>}
        </div>
        <div className="files-pane-reader min-h-0 min-w-0 flex-col overflow-hidden">
          <PreviewPane docked tabs={tabs} activeId={activeTab?.id ?? null} onSelect={activateFile}
            dockedHeaderStart={
              <button ref={showTreeRef} type="button" className={`files-pane-show-tree ${treeButtonClass}`}
                aria-controls={treeId} aria-expanded={false} aria-label={t("filesPane.showTree")} title={t("filesPane.showTree")}
                onClick={() => toggleTree(true)}>
                <PanelLeft className="h-4 w-4" aria-hidden />
              </button>
            }
            onCloseTab={closeTab} onCloseAll={() => store.closeAll(paneKey)}
            tabProjectName={tab => tabs.some(other => other.source?.scopeKey !== tab.source?.scopeKey) ? tab.source?.projectName : undefined}
            wrapTab={(tab, item) => { const source = findSource(tab); return source ? <FileScope source={source}>{item}</FileScope> : item; }}>
            {activeTab && activeSource && <FileReader key={activeTab.id} paneKey={paneKey} tab={activeTab} source={activeSource} store={store}
              onOpen={path => { setTreeForTab(null); onOpenFile(path, activeSource); }} />}
          </PreviewPane>
        </div>
      </div>
    </div>
  </ToastProvider>;
}
