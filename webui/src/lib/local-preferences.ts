export type LocalActivityMode = "auto" | "expanded";
export type ReadingTextSize = "small" | "standard" | "large" | "custom";
export const MIN_READING_SIZE = 14;
export const MAX_READING_SIZE = 28;
export type FileEditDisplayMode = "summary" | "diff" | "collapsed_diff";
export type StreamingTextMode = "letter" | "word" | "phrase";

export interface LocalPreferences {
  themeStyle: "default" | "plain" | "paper" | "sunset" | "custom";
  activityMode: LocalActivityMode;
  readingTextSize: ReadingTextSize;
  customReadingTextSize: number;
  codeWrap: boolean;
  streamingTextMode: StreamingTextMode;
  brandLogos: boolean;
  browserNotifications: boolean;
  notificationLegacyAutomatic: boolean;
  notificationReplyPreview: boolean;
  // Pending reconciliation with the gateway. Remember the old browser choice only if opted in.
  notificationPreviewMigration?: "on" | "off" | "push-only";
  notificationSound: boolean;
  fileEditDisplayMode: FileEditDisplayMode;
}

export const LOCAL_PREFS_STORAGE_KEY = "nanobot-webui.settings-preferences";
export const LOCAL_PREFS_CHANGED_EVENT = "nanobot-webui.local-preferences-changed";
const LOCAL_PREFS_SCHEMA_VERSION = 2;

type PersistedLocalPreferences = Partial<LocalPreferences> & {
  schemaVersion?: number;
};

export const DEFAULT_LOCAL_PREFS: LocalPreferences = {
  themeStyle: "default",
  activityMode: "auto",
  readingTextSize: "standard",
  customReadingTextSize: 18,
  codeWrap: true,
  streamingTextMode: "letter",
  brandLogos: true,
  browserNotifications: false,
  notificationLegacyAutomatic: false,
  notificationReplyPreview: false,
  notificationSound: false,
  fileEditDisplayMode: "summary",
};

function normalizeFileEditDisplayMode(value: unknown): FileEditDisplayMode {
  return value === "diff" || value === "collapsed_diff" ? value : "summary";
}

function normalizeStreamingTextMode(value: unknown): StreamingTextMode {
  return value === "word" || value === "phrase" ? value : "letter";
}

export function readLocalPreferences(): LocalPreferences {
  try {
    const raw = window.localStorage.getItem(LOCAL_PREFS_STORAGE_KEY);
    // A previous push-only enrollment may have had no local preferences at all.
    const parsed = (raw ? JSON.parse(raw) : {}) as PersistedLocalPreferences;
    const legacy = parsed.schemaVersion === undefined || parsed.schemaVersion === 1;
    const browserNotifications = parsed.browserNotifications === true;
    const migration = parsed.notificationPreviewMigration;
    const notificationPreviewMigration = legacy
      ? browserNotifications ? (parsed.notificationReplyPreview === true ? "on" : "off") : "push-only"
      : migration === "on" || migration === "off" || migration === "push-only" ? migration : undefined;
    return {
      themeStyle: parsed.themeStyle === "paper" || parsed.themeStyle === "sunset"
        || parsed.themeStyle === "custom" || parsed.themeStyle === "plain"
        ? parsed.themeStyle : "default",
      activityMode: parsed.activityMode === "expanded" ? "expanded" : "auto",
      readingTextSize: parsed.readingTextSize === "small" || parsed.readingTextSize === "large" || parsed.readingTextSize === "custom"
        ? parsed.readingTextSize : "standard",
      customReadingTextSize: typeof parsed.customReadingTextSize === "number" && Number.isFinite(parsed.customReadingTextSize)
        ? Math.min(MAX_READING_SIZE, Math.max(MIN_READING_SIZE, Math.round(parsed.customReadingTextSize)))
        : DEFAULT_LOCAL_PREFS.customReadingTextSize,
      codeWrap: parsed.codeWrap !== false,
      streamingTextMode: normalizeStreamingTextMode(parsed.streamingTextMode),
      brandLogos: (parsed.schemaVersion !== 1 && parsed.schemaVersion !== LOCAL_PREFS_SCHEMA_VERSION) || parsed.brandLogos !== false,
      browserNotifications,
      notificationLegacyAutomatic: browserNotifications && (legacy || parsed.notificationLegacyAutomatic === true),
      notificationReplyPreview: !notificationPreviewMigration && parsed.notificationReplyPreview === true,
      ...(notificationPreviewMigration ? { notificationPreviewMigration } : {}),
      notificationSound: parsed.notificationSound === true,
      fileEditDisplayMode: normalizeFileEditDisplayMode(parsed.fileEditDisplayMode),
    };
  } catch {
    return DEFAULT_LOCAL_PREFS;
  }
}

export function writeLocalPreferences(preferences: LocalPreferences): void {
  const normalized = !preferences.browserNotifications && preferences.notificationLegacyAutomatic
    ? { ...preferences, notificationLegacyAutomatic: false }
    : preferences;
  try {
    window.localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
      schemaVersion: LOCAL_PREFS_SCHEMA_VERSION,
      ...normalized,
    }));
  } catch {
    // Browser-only preferences should never block settings.
  }
  window.dispatchEvent(new CustomEvent<LocalPreferences>(
    LOCAL_PREFS_CHANGED_EVENT,
    { detail: normalized },
  ));
}
