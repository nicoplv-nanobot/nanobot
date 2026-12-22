type RecoveryStatus = "resuming" | "awaiting_user" | "recovered" | "failed"

export interface RecoveryState {
  status: RecoveryStatus
  recovery_id: string
  reason?: string
  attempts?: number
  can_continue?: boolean
  failure_error_kind?: string
  failure_provider?: string
  failure_model?: string
  failure_detail?: string
  reply_preserved?: boolean
}

type CompactionReason = "idle" | "context_pressure" | "manual" | "provider_native"

export interface ContextCompaction {
  reason?: CompactionReason
  id: string
  phase: "started" | "succeeded" | "failed" | "cancelled"
}

export interface RetryStatus {
  state: "waiting" | "recovered" | "cleared" | "exhausted"
  attempt: number
  max_attempts?: number
  error_kind: string
  retry_after_s?: number
}

type TurnFailureNotice = {
  event: "turn_failure_notice"
  chat_id: string
  failure_kind: "model" | "internal" | "tool"
  failure_error_kind?: string
}

export type NotificationEvent =
  | TurnFailureNotice
  | ({ event: "retry_status"; chat_id: string; turn_id?: string } & RetryStatus)
  | ({ event: "recovery_state"; chat_id: string; turn_id?: string } & RecoveryState)
  | {
      event: "context_compaction"
      chat_id: string
      turn_id?: string
      compaction_id: string
      phase: ContextCompaction["phase"]
      reason?: CompactionReason
    }

export interface NotificationOffer {
  event: "notification_offer"
  notice_id: string
  chat_id: string
  url: string
  title: string
  body: string
  expires_at_ms: number
  ttl_ms?: number
  has_preview?: boolean
  mode: "in_app" | "browser"
}

export interface NotificationPresence {
  device_id: string
  browser: boolean
  legacy_automatic: boolean
  previews: boolean
  locale: string
  visible: boolean
  focused: boolean
  chat_id: string | null
}

export type NotificationAckStatus = "submitted" | "in_app" | "handled" | "failed"
export interface NotificationAck {
  device_id: string
  notice_id: string
  status: NotificationAckStatus
}

export function decodeNotificationOffer(value: unknown): NotificationOffer | null {
  if (!isRecord(value) || value.event !== "notification_offer"
    || typeof value.notice_id !== "string" || !value.notice_id || value.notice_id.length > 2048
    || typeof value.chat_id !== "string" || !value.chat_id
    || typeof value.url !== "string"
    || typeof value.title !== "string" || typeof value.body !== "string"
    || typeof value.expires_at_ms !== "number" || !Number.isFinite(value.expires_at_ms)
    || (value.ttl_ms !== undefined && (typeof value.ttl_ms !== "number" || !Number.isFinite(value.ttl_ms)))
    || !optional(value.has_preview, "boolean")
    || (value.mode !== "in_app" && value.mode !== "browser")) return null
  return value as unknown as NotificationOffer
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function optional(value: unknown, type: "boolean" | "number" | "string"): boolean {
  return value === undefined || typeof value === type
}

export function isCompactionReason(value: unknown): value is CompactionReason {
  return value === "idle" || value === "context_pressure" || value === "manual" || value === "provider_native"
}

export function isCompactionPhase(value: unknown): value is ContextCompaction["phase"] {
  return value === "started" || value === "succeeded" || value === "failed" || value === "cancelled"
}

export function isRecoveryState(value: unknown): value is RecoveryState {
  return isRecord(value)
    && typeof value.status === "string"
    && ["resuming", "awaiting_user", "recovered", "failed"].includes(value.status)
    && typeof value.recovery_id === "string"
    && optional(value.reason, "string")
    && optional(value.attempts, "number")
    && optional(value.can_continue, "boolean")
    && optional(value.failure_error_kind, "string")
    && optional(value.failure_provider, "string")
    && optional(value.failure_model, "string")
    && optional(value.failure_detail, "string")
    && optional(value.reply_preserved, "boolean")
}

export function decodeNotification(value: unknown): NotificationEvent | null | undefined {
  if (!isRecord(value)) return undefined
  if (!["turn_failure_notice", "recovery_state", "context_compaction", "retry_status"].includes(String(value.event))) return undefined
  if (typeof value.chat_id !== "string" || !optional(value.turn_id, "string")) return null
  if (value.event === "turn_failure_notice") {
    return (value.failure_kind === "model" || value.failure_kind === "internal" || value.failure_kind === "tool")
      && optional(value.failure_error_kind, "string") ? value as TurnFailureNotice : null
  }
  if (value.event === "retry_status") {
    return isRetryStatus(value) ? value as unknown as NotificationEvent : null
  }
  if (value.event === "recovery_state") {
    return isRecoveryState(value) ? value as unknown as NotificationEvent : null
  }
  return typeof value.compaction_id === "string" && value.compaction_id.length > 0
    && isCompactionPhase(value.phase)
    && (value.reason === undefined || isCompactionReason(value.reason))
    ? value as unknown as NotificationEvent : null
}

function isRetryStatus(value: Record<string, unknown>): boolean {
  return typeof value.state === "string"
    && ["waiting", "recovered", "cleared", "exhausted"].includes(value.state)
    && typeof value.attempt === "number"
    && Number.isInteger(value.attempt)
    && value.attempt >= 1
    && (value.max_attempts === undefined
      || (typeof value.max_attempts === "number"
        && Number.isInteger(value.max_attempts)
        && value.max_attempts >= value.attempt))
    && typeof value.error_kind === "string"
    && (value.retry_after_s === undefined
      || (typeof value.retry_after_s === "number"
        && Number.isFinite(value.retry_after_s)
        && value.retry_after_s >= 0))
}

export function acceptsCompactionPhase(
  current: ContextCompaction["phase"] | undefined,
  incoming: ContextCompaction["phase"],
): boolean {
  return current === undefined || (current === "started" && incoming !== "started")
}
