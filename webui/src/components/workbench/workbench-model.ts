import type {
  WorkbenchFilesPaneDescriptor,
  WorkbenchFilesPaneKey,
  WorkbenchLayout,
  WorkbenchPaneDescriptor,
  WorkbenchState,
  WorkbenchTabState,
} from "@/lib/types";

export type {
  WorkbenchLayout,
  WorkbenchState,
} from "@/lib/types";

export const MAX_WORKBENCH_PANES = 4;

const FILES_PANE_PREFIX = "files:";
const MAX_KEY_LENGTH = 512;
const MAX_TITLE_LENGTH = 160;

const WORKBENCH_LAYOUTS = [
  "columns",
  "rows",
  "grid",
  "bsp",
  "main-stack",
] as const;

interface WorkbenchTabMatch {
  tabKey: string;
  tab: WorkbenchTabState;
}

export const EMPTY_WORKBENCH_STATE: WorkbenchState = {
  version: 1,
  tabs: {},
};

function isLayout(value: unknown): value is WorkbenchLayout {
  return typeof value === "string"
    && (WORKBENCH_LAYOUTS as readonly string[]).includes(value);
}

function hasFilesPaneNamespace(key: string): boolean {
  return key.startsWith(FILES_PANE_PREFIX);
}

export function isWorkbenchFilesPaneKey(key: string): key is WorkbenchFilesPaneKey {
  return /^files:[a-z0-9-]{1,80}$/.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeKey(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_KEY_LENGTH) : "";
}

function uniqueKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map(normalizeKey).filter(Boolean)));
}

function normalizeTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return Array.from(value.trim()).slice(0, MAX_TITLE_LENGTH).join("") || null;
}

function normalizeSplitRatios(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_WORKBENCH_PANES - 1)
    .filter((ratio): ratio is number => typeof ratio === "number" && Number.isFinite(ratio))
    .map((ratio) => Number(Math.min(0.95, Math.max(0.05, ratio)).toFixed(4)));
}

function filesPaneDescriptor(source: unknown): WorkbenchFilesPaneDescriptor {
  const sourceSessionKey = normalizeKey(source);
  return sourceSessionKey && !hasFilesPaneNamespace(sourceSessionKey)
    ? { kind: "files", sourceSessionKey }
    : { kind: "files" };
}

function filesDescriptorForPane(tab: WorkbenchTabState, key: string): WorkbenchFilesPaneDescriptor | undefined {
  return isWorkbenchFilesPaneKey(key) ? tab.filePanes?.[key] : undefined;
}

export function workbenchPaneDescriptor(tab: WorkbenchTabState, paneKey: string): WorkbenchPaneDescriptor | null {
  if (!tab.paneKeys.includes(paneKey)) return null;
  if (hasFilesPaneNamespace(paneKey)) return filesDescriptorForPane(tab, paneKey) ?? null;
  return { kind: "conversation", sessionKey: paneKey };
}

function withPaneMembership(tab: WorkbenchTabState, paneKeys: string[]): WorkbenchTabState {
  const requestedLayoutPaneKeys = tab.layoutPaneKeys.filter((key) => paneKeys.includes(key));
  const layoutPaneKeys = [
    ...requestedLayoutPaneKeys,
    ...paneKeys.filter((key) => !requestedLayoutPaneKeys.includes(key)),
  ];
  const filePanes = paneKeys.flatMap((key) => {
    const descriptor = filesDescriptorForPane(tab, key);
    return descriptor ? [[key, descriptor] as const] : [];
  });
  const minimized = new Set(tab.minimizedPaneKeys);
  // Removing the last visible pane must not leave the tab entirely minimized.
  if (paneKeys.every((key) => minimized.has(key))) minimized.delete(layoutPaneKeys[0]);
  const minimizedPaneKeys = paneKeys.filter((key) => minimized.has(key));
  return {
    explicit: tab.explicit,
    title: tab.title,
    paneKeys,
    layoutPaneKeys,
    layout: tab.layout,
    splitRatios: tab.splitRatios,
    ...(filePanes.length ? { filePanes: Object.fromEntries(filePanes) } : {}),
    ...(minimizedPaneKeys.length ? { minimizedPaneKeys } : {}),
  };
}

function shouldPersistTab(tab: WorkbenchTabState): boolean {
  return tab.paneKeys.length > 0 && (tab.explicit || tab.paneKeys.length > 1 || Boolean(tab.filePanes));
}

function normalizeTab(value: Record<string, unknown>, claimedKeys: ReadonlySet<string>): WorkbenchTabState {
  const filePanes: Record<string, WorkbenchFilesPaneDescriptor> = {};
  const rawFilePanes = isRecord(value.filePanes) ? value.filePanes : {};
  const paneKeys = uniqueKeys(value.paneKeys).filter((key) => {
    if (claimedKeys.has(key)) return false;
    if (!hasFilesPaneNamespace(key)) return true;
    if (!isWorkbenchFilesPaneKey(key)) return false;
    const descriptor = rawFilePanes[key];
    if (!isRecord(descriptor) || descriptor.kind !== "files") return false;
    filePanes[key] = filesPaneDescriptor(descriptor.sourceSessionKey);
    return true;
  }).slice(0, MAX_WORKBENCH_PANES);
  const title = normalizeTitle(value.title);
  return withPaneMembership({
    explicit: value.explicit === true || title !== null,
    title,
    paneKeys,
    layoutPaneKeys: uniqueKeys(value.layoutPaneKeys),
    layout: isLayout(value.layout) ? value.layout : "columns",
    splitRatios: normalizeSplitRatios(value.splitRatios),
    filePanes,
    minimizedPaneKeys: uniqueKeys(value.minimizedPaneKeys),
  }, paneKeys);
}

function standaloneTabKeyBase(paneKey: string): string {
  return `tab:${paneKey}`;
}

function availableStandaloneTabKey(
  tabs: Readonly<Record<string, WorkbenchTabState>>,
  paneKey: string,
): string {
  const base = standaloneTabKeyBase(paneKey);
  if (!Object.hasOwn(tabs, base)) return base;
  let suffix = 2;
  while (Object.hasOwn(tabs, `${base}:${suffix}`)) suffix += 1;
  return `${base}:${suffix}`;
}

function defaultWorkbenchTab(paneKey: string): WorkbenchTabState {
  return {
    explicit: false,
    title: null,
    paneKeys: [paneKey],
    layoutPaneKeys: [paneKey],
    layout: "columns",
    splitRatios: [],
  };
}

export function normalizeWorkbenchState(raw: unknown): WorkbenchState {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.tabs)) return EMPTY_WORKBENCH_STATE;
  const tabs = new Map<string, WorkbenchTabState>();
  const claimedKeys = new Set<string>();
  for (const [rawKey, rawTab] of Object.entries(raw.tabs)) {
    const tabKey = normalizeKey(rawKey);
    if (!tabKey || tabs.has(tabKey) || !isRecord(rawTab)) continue;
    const tab = normalizeTab(rawTab, claimedKeys);
    if (!shouldPersistTab(tab)) continue;
    for (const key of tab.paneKeys) claimedKeys.add(key);
    tabs.set(tabKey, tab);
  }
  return { version: 1, tabs: Object.fromEntries(tabs) };
}

export function workbenchTab(
  state: WorkbenchState,
  tabKey: string,
): WorkbenchTabState | null {
  return Object.hasOwn(state.tabs, tabKey) ? state.tabs[tabKey] : null;
}

export function workbenchTabForPane(
  state: WorkbenchState,
  paneKey: string,
): WorkbenchTabMatch {
  const match = Object.entries(state.tabs).find(([, tab]) => tab.paneKeys.includes(paneKey));
  if (match) return { tabKey: match[0], tab: match[1] };
  return {
    tabKey: availableStandaloneTabKey(state.tabs, paneKey),
    tab: defaultWorkbenchTab(paneKey),
  };
}

function updateTab(
  state: WorkbenchState,
  tabKey: string,
  update: (tab: WorkbenchTabState) => WorkbenchTabState,
): WorkbenchState {
  const current = workbenchTab(state, tabKey);
  if (!current) return state;
  const next = update(current);
  if (next === current) return state;
  return {
    version: 1,
    tabs: {
      ...state.tabs,
      [tabKey]: next,
    },
  };
}

export function addWorkbenchPane(
  state: WorkbenchState,
  anchorPaneKey: string,
  paneKey: string,
): WorkbenchState {
  if (!anchorPaneKey || !paneKey || anchorPaneKey === paneKey) return state;
  const target = workbenchTabForPane(state, anchorPaneKey);
  if (workbenchTab(state, target.tabKey)) return attachWorkbenchPane(state, target.tabKey, paneKey);
  if (hasFilesPaneNamespace(anchorPaneKey)) return state;
  const withTarget = {
    version: 1 as const,
    tabs: {
      ...state.tabs,
      [target.tabKey]: target.tab,
    },
  };
  const next = attachWorkbenchPane(withTarget, target.tabKey, paneKey);
  return next === withTarget ? state : next;
}

/** Add a fresh Files instance next to an anchor, or in a persistable standalone tab. */
export function addWorkbenchFilesPane(
  state: WorkbenchState,
  anchorPaneKey: string | null,
  paneKey: string,
  sourceSessionKey?: string,
): WorkbenchState {
  if (!isWorkbenchFilesPaneKey(paneKey)) return state;
  const standalone = workbenchTabForPane(state, paneKey);
  if (workbenchTab(state, standalone.tabKey)) return state;
  const target = anchorPaneKey === null ? standalone : workbenchTabForPane(state, anchorPaneKey);
  if (anchorPaneKey !== null && (
    !anchorPaneKey || anchorPaneKey === paneKey
    || (hasFilesPaneNamespace(anchorPaneKey) && !filesDescriptorForPane(target.tab, anchorPaneKey))
    || target.tab.paneKeys.length >= MAX_WORKBENCH_PANES
  )) return state;

  const descriptor = filesPaneDescriptor(sourceSessionKey);
  const tab = anchorPaneKey === null
    ? { ...target.tab, filePanes: { [paneKey]: descriptor } }
    : appendPane(target.tab, paneKey, descriptor);
  return { version: 1, tabs: { ...state.tabs, [target.tabKey]: tab } };
}

export function createWorkbenchTab(
  state: WorkbenchState,
  paneKey: string,
): WorkbenchState {
  if (!paneKey) return state;
  const match = workbenchTabForPane(state, paneKey);
  if (workbenchTab(state, match.tabKey)) {
    return updateTab(state, match.tabKey, (tab) => (
      tab.explicit ? tab : { ...tab, explicit: true }
    ));
  }
  if (hasFilesPaneNamespace(paneKey)) return state;
  return {
    version: 1,
    tabs: {
      ...state.tabs,
      [match.tabKey]: { ...match.tab, explicit: true },
    },
  };
}

function removePaneFromTab(tab: WorkbenchTabState, paneKey: string): WorkbenchTabState {
  return withPaneMembership(
    { ...tab, splitRatios: [] },
    tab.paneKeys.filter((key) => key !== paneKey),
  );
}

function appendPane(
  tab: WorkbenchTabState,
  paneKey: string,
  descriptor?: WorkbenchFilesPaneDescriptor,
  minimized = false,
): WorkbenchTabState {
  return withPaneMembership({
    ...tab,
    splitRatios: [],
    filePanes: descriptor ? { ...tab.filePanes, [paneKey]: descriptor } : tab.filePanes,
    minimizedPaneKeys: minimized ? [...(tab.minimizedPaneKeys ?? []), paneKey] : tab.minimizedPaneKeys,
  }, [...tab.paneKeys, paneKey]);
}

export function detachWorkbenchPane(
  state: WorkbenchState,
  tabKey: string,
  paneKey: string,
): WorkbenchState {
  const tab = workbenchTab(state, tabKey);
  if (!tab?.paneKeys.includes(paneKey)) return state;
  const next = removePaneFromTab(tab, paneKey);
  const tabs = { ...state.tabs };
  if (shouldPersistTab(next)) tabs[tabKey] = next;
  else delete tabs[tabKey];
  return { version: 1, tabs };
}

export function detachArchivePanes(before: WorkbenchState, keys: readonly string[]) {
  let state = before;
  const changed = Object.entries(before.tabs).filter(([, tab]) => tab.paneKeys.some(key => keys.includes(key)));
  for (const [tabKey, tab] of changed) {
    for (const key of tab.paneKeys) if (keys.includes(key)) state = detachWorkbenchPane(state, tabKey, key);
  }
  const restore = (current: WorkbenchState, restoring: readonly string[]): WorkbenchState => {
    let next = current;
    for (const [tabKey, tab] of changed) {
      if (JSON.stringify(next.tabs[tabKey]) !== JSON.stringify(state.tabs[tabKey])) continue;
      if (tab.paneKeys.some(key => keys.includes(key) && !restoring.includes(key))) continue;
      if (Object.entries(next.tabs).some(([other, group]) => other !== tabKey && group.paneKeys.some(key => tab.paneKeys.includes(key)))) continue;
      next = { ...next, tabs: { ...next.tabs, [tabKey]: tab } };
    }
    return next;
  };
  return { state, restore };
}

export function dissolveWorkbenchTab(
  state: WorkbenchState,
  tabKey: string,
): WorkbenchState {
  const tab = workbenchTab(state, tabKey);
  if (!tab || (!tab.explicit && tab.paneKeys.length === 1)) return state;
  const tabs = { ...state.tabs };
  delete tabs[tabKey];
  // Chat panes become implicit standalone tabs. Files have no catalog to fall back to.
  for (const paneKey of tab.paneKeys) {
    const descriptor = filesDescriptorForPane(tab, paneKey);
    if (!descriptor) continue;
    tabs[availableStandaloneTabKey(tabs, paneKey)] = {
      ...defaultWorkbenchTab(paneKey), filePanes: { [paneKey]: descriptor },
    };
  }
  return { version: 1, tabs };
}

export function attachWorkbenchPane(
  state: WorkbenchState,
  targetTabKey: string,
  paneKey: string,
): WorkbenchState {
  if (!targetTabKey || !paneKey) return state;
  const target = workbenchTab(state, targetTabKey);
  if (!target || target.paneKeys.includes(paneKey) || target.paneKeys.length >= MAX_WORKBENCH_PANES) return state;

  const source = workbenchTabForPane(state, paneKey);
  const descriptor = filesDescriptorForPane(source.tab, paneKey);
  if (hasFilesPaneNamespace(paneKey) && !descriptor) return state;

  const detached = detachWorkbenchPane(state, source.tabKey, paneKey);
  return updateTab(detached, targetTabKey, () => appendPane(
    target, paneKey, descriptor, source.tab.minimizedPaneKeys?.includes(paneKey),
  ));
}

export function renameWorkbenchTab(
  state: WorkbenchState,
  tabKey: string,
  title: string,
): WorkbenchState {
  const normalized = normalizeTitle(title);
  if (!normalized) return state;
  return updateTab(state, tabKey, (tab) => (
    tab.title === normalized && tab.explicit
      ? tab
      : { ...tab, explicit: true, title: normalized }
  ));
}

export function setWorkbenchLayout(
  state: WorkbenchState,
  tabKey: string,
  layout: WorkbenchLayout,
): WorkbenchState {
  return updateTab(state, tabKey, (tab) => (
    tab.layout === layout ? tab : { ...tab, layout, splitRatios: [] }
  ));
}

export function setWorkbenchSplitRatios(
  state: WorkbenchState,
  tabKey: string,
  splitRatios: readonly number[],
): WorkbenchState {
  return updateTab(state, tabKey, (tab) => {
    const normalized = normalizeSplitRatios(splitRatios);
    return normalized.length === tab.splitRatios.length
      && normalized.every((ratio, index) => ratio === tab.splitRatios[index])
      ? tab
      : { ...tab, splitRatios: normalized };
  });
}

export function setWorkbenchPaneLayoutOrder(
  state: WorkbenchState,
  tabKey: string,
  paneKeys: readonly string[],
): WorkbenchState {
  return updateTab(state, tabKey, (tab) => {
    const requested = uniqueKeys(paneKeys).filter((key) => tab.paneKeys.includes(key));
    const layoutPaneKeys = [
      ...requested,
      ...tab.paneKeys.filter((key) => !requested.includes(key)),
    ];
    return layoutPaneKeys.every((key, index) => tab.layoutPaneKeys[index] === key)
      ? tab
      : { ...tab, layoutPaneKeys };
  });
}

export function setWorkbenchPaneMinimized(
  state: WorkbenchState,
  tabKey: string,
  paneKey: string,
  minimized: boolean,
): WorkbenchState {
  return updateTab(state, tabKey, (tab) => {
    if (!tab.paneKeys.includes(paneKey)) return tab;
    const keys = tab.minimizedPaneKeys ?? [];
    if (keys.includes(paneKey) === minimized) return tab;
    if (minimized && tab.paneKeys.length - keys.length <= 1) return tab;
    const minimizedPaneKeys = minimized ? [...keys, paneKey] : keys.filter((key) => key !== paneKey);
    return withPaneMembership({ ...tab, minimizedPaneKeys }, tab.paneKeys);
  });
}

export function reconcileWorkbench(
  state: WorkbenchState,
  validKeys: ReadonlySet<string>,
): WorkbenchState {
  const tabs = new Map<string, WorkbenchTabState>();
  const claimedPaneKeys = new Set<string>();

  for (const [tabKey, tab] of Object.entries(state.tabs)) {
    const paneKeys = tab.paneKeys.filter((key) => !claimedPaneKeys.has(key) && (
      hasFilesPaneNamespace(key) ? Boolean(filesDescriptorForPane(tab, key)) : validKeys.has(key)
    )).slice(0, MAX_WORKBENCH_PANES);
    const nextTab = withPaneMembership({
      ...tab,
      splitRatios: paneKeys.length === tab.paneKeys.length ? tab.splitRatios : [],
    }, paneKeys);
    if (!shouldPersistTab(nextTab)) continue;
    for (const paneKey of paneKeys) claimedPaneKeys.add(paneKey);
    tabs.set(tabKey, nextTab);
  }

  const nextTabs = Object.fromEntries(tabs);
  return JSON.stringify(state.tabs) === JSON.stringify(nextTabs)
    ? state
    : { version: 1, tabs: nextTabs };
}
