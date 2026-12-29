import type { SharedFileRoot } from "@/lib/endpoints/previews";
import { useCallback, useState, useSyncExternalStore } from "react";

export interface WorkspaceFileSource {
  sessionKey: string;
  chatId: string;
  temporary: boolean;
  rootPath: string;
  projectName: string;
  scopeKey: string;
  sharedRoot?: SharedFileRoot;
}

export interface PreviewTab {
  source?: WorkspaceFileSource;
  id: string;
  value: string;
  canonicalPath?: string;
}

export interface FilePreviewState {
  /** Panel visibility is independent of the open tabs: hiding keeps tabs,
   * selection, and width so reopening restores them exactly. */
  visible: boolean;
  tabs: PreviewTab[];
  activeId: string | null;
  width: number;
}

const EMPTY_PREVIEW: FilePreviewState = { visible: false, tabs: [], activeId: null, width: 544 };

/** Per-session, per-tab reader preferences (Markdown mode + scroll). */
export interface FilePreviewReaderState {
  mode: "preview" | "source";
  scrollTop: number;
}

const readerKey = (key: string, tabValue: string) => `${key}\n${tabValue}`;
const fileId = (value: string, source?: WorkspaceFileSource) => source
  ? `scoped:${JSON.stringify([source.scopeKey, value])}` : `file:${value}`;

export class FilePreviewStore {
  private states = new Map<string, FilePreviewState>();
  private readerStates = new Map<string, FilePreviewReaderState>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  get(key: string | null): FilePreviewState {
    return key ? this.states.get(key) ?? EMPTY_PREVIEW : EMPTY_PREVIEW;
  }

  update(key: string, patch: Partial<FilePreviewState>) {
    const previous = this.get(key);
    const next = { ...previous, ...patch };
    if (previous.visible === next.visible && previous.tabs === next.tabs && previous.width === next.width && previous.activeId === next.activeId) return;
    this.states.set(key, next);
    this.listeners.forEach((listener) => listener());
  }

  show(key: string) {
    this.update(key, { visible: true });
  }

  hide(key: string) {
    this.update(key, { visible: false });
  }

  open(key: string, value: string, source?: WorkspaceFileSource) {
    const previous = this.get(key);
    const id = fileId(value, source);
    const tabs = previous.tabs.some((tab) => tab.id === id)
      ? previous.tabs : [...previous.tabs, { id, value, ...(source ? { source } : {}) }];
    // Opening a file (even an already-selected tab) reveals the panel.
    this.update(key, { visible: true, tabs, activeId: id });
  }

  resolveFile(key: string, path: string, canonicalPath: string, source?: WorkspaceFileSource) {
    const previous = this.get(key);
    const id = fileId(path, source);
    const current = previous.tabs.find(tab => tab.id === id);
    if (!current || current.canonicalPath === canonicalPath) return;
    const existing = previous.tabs.find(tab => tab.id !== id && tab.source?.scopeKey === source?.scopeKey && tab.canonicalPath === canonicalPath);
    const tabs = existing
      ? previous.tabs.filter(tab => tab.id !== id)
      : previous.tabs.map(tab => tab.id === id ? { ...tab, canonicalPath } : tab);
    this.update(key, { tabs,
      activeId: existing && previous.activeId === id ? existing.id : previous.activeId });
  }

  select(key: string, id: string) {
    if (this.get(key).tabs.some((tab) => tab.id === id)) this.update(key, { activeId: id });
  }

  getReaderState(key: string, tabValue: string): FilePreviewReaderState | undefined {
    const saved = this.readerStates.get(readerKey(key, tabValue));
    return saved ? { ...saved } : undefined;
  }

  saveReaderState(key: string, tabValue: string, patch: Partial<FilePreviewReaderState>) {
    const current = this.readerStates.get(readerKey(key, tabValue)) ?? { mode: "preview" as const, scrollTop: 0 };
    const next = { ...current, ...patch };
    if (next.mode === current.mode && next.scrollTop === current.scrollTop) return;
    this.readerStates.set(readerKey(key, tabValue), next);
  }

  forgetReaderState(key: string, tabValue: string) {
    this.readerStates.delete(readerKey(key, tabValue));
  }

  closeTab(key: string, id: string) {
    const previous = this.get(key);
    const index = previous.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const closed = previous.tabs[index];
    this.readerStates.delete(readerKey(key, closed.source ? closed.id : closed.value));
    const tabs = previous.tabs.filter((tab) => tab.id !== id);
    const activeId = previous.activeId === id
      ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : previous.activeId;
    this.update(key, { tabs, activeId });
  }

  /** Clear every tab without changing visibility or width. */
  closeAll(key: string) {
    for (const tab of this.get(key).tabs) this.readerStates.delete(readerKey(key, tab.source ? tab.id : tab.value));
    this.update(key, { tabs: [], activeId: null });
  }

  /** Legacy alias: closing the preview no longer discards tabs. */
  close(key: string) {
    this.closeAll(key);
  }

  delete(key: string) {
    const prefix = `${key}\n`;
    for (const storedKey of [...this.readerStates.keys()]) {
      if (storedKey.startsWith(prefix)) this.readerStates.delete(storedKey);
    }
    if (this.states.delete(key)) this.listeners.forEach((listener) => listener());
  }

  clear() {
    this.states.clear();
    this.readerStates.clear();
    this.listeners.forEach((listener) => listener());
  }
}

export function useFilePreviewState(key: string | null, sharedStore?: FilePreviewStore) {
  const [localStore] = useState(() => new FilePreviewStore());
  const store = sharedStore ?? localStore;
  const snapshot = useCallback(() => store.get(key), [key, store]);
  const state = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  const openFile = useCallback((path: string) => {
    if (key) store.open(key, path);
  }, [key, store]);
  const resolveFile = useCallback((path: string, canonicalPath: string) => {
    if (key) store.resolveFile(key, path, canonicalPath);
  }, [key, store]);
  const setWidth = useCallback((width: number) => {
    if (key) store.update(key, { width });
  }, [key, store]);
  const selectTab = useCallback((id: string) => {
    if (key) store.select(key, id);
  }, [key, store]);
  const closeTab = useCallback((id: string) => {
    if (key) store.closeTab(key, id);
  }, [key, store]);
  const close = useCallback(() => {
    if (key) store.close(key);
  }, [key, store]);
  const closeAll = useCallback(() => {
    if (key) store.closeAll(key);
  }, [key, store]);
  const showPreview = useCallback(() => {
    if (key) store.show(key);
  }, [key, store]);
  const hidePreview = useCallback(() => {
    if (key) store.hide(key);
  }, [key, store]);
  return { state, openFile, resolveFile, selectTab, closeTab, close, closeAll, showPreview, hidePreview, setWidth };
}
