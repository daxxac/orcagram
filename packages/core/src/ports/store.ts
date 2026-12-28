import type { AgentState, Answer, NotificationType, Priority, ProjectMode, ReplyMode } from '@orcagram/shared'

/**
 * Persistence port. The daemon implements it with SQLite; tests and the demo use the in-memory
 * implementation. All methods are synchronous: both backends are local and fast, and a single
 * writer (the daemon) owns the database.
 */

export interface StoredProject {
  /** The host's id for the project. It can change: see `TopicService.upsertFromHost`. */
  id: string
  /** The host's repositories in the project: they stay the same when its id changes. */
  repoIds: string[]
  name: string
  /** Effective mode applied at the last sync. */
  mode: ProjectMode
  /** Mode chosen explicitly by the user (CLI, plugin, `/bind`); `null` = automatic. */
  userMode: ProjectMode | null
  /** Emoji chosen by the user, or kept when the project's id changed; `null` = automatic. */
  emoji: string | null
  removed: boolean
  hidden: boolean
  paths: string[]
  firstSeenAt: number
  lastSeenAt: number
  threadId: number | null
  topicTitle: string | null
  /** The user renamed the topic by hand: never rename it automatically again. */
  topicTitleLocked: boolean
  topicCreatedBy: 'orcagram' | 'manual' | null
}

export interface StoredSession {
  sessionId: string
  agentType: string
  kind: 'terminal' | 'chat'
  state: AgentState
  stateChangedAt: number
  projectId: string | null
  worktreeId: string | null
  worktreePath: string | null
  workspaceName: string | null
  branch: string | null
  title: string | null
  lastAssistantMessage: string | null
  paneKey: string | null
  terminalHandle: string | null
  incarnationId: string | null
  live: boolean
  firstSeenAt: number
  lastSeenAt: number
  endedAt: number | null
  /** The host's own timestamp of the session's latest activity; null until Orcagram has seen one. */
  activityAt: number | null
  /** How the host resumes this session (`HostSession.resumeRef`), kept after the session ends. */
  resumeRef: string | null
}

export type BindingKind = 'notification' | 'question' | 'user_message' | 'system'

/** Telegram message → agent session, recorded at send time (bots never receive their own messages). */
export interface MessageBinding {
  messageId: number
  threadId: number | null
  kind: BindingKind
  projectId: string | null
  sessionId: string | null
  agentType: string | null
  paneKey: string | null
  terminalHandle: string | null
  incarnationId: string | null
  worktreeId: string | null
  branch: string | null
  notificationId: string | null
  replyMode: ReplyMode | 'none'
  createdAt: number
}

export type NotificationStatus = 'sent' | 'open' | 'answered' | 'expired' | 'cancelled'

export interface StoredNotification {
  id: string
  type: NotificationType
  title: string | null
  body: string
  priority: Priority
  projectId: string | null
  sessionId: string | null
  agentType: string | null
  branch: string | null
  threadId: number | null
  /** The card's messages (its text split in parts, then its files), in order. */
  messageIds: number[]
  /** The message carrying the card's inline buttons (the last part of its text); null without buttons. */
  buttonMessageId: number | null
  replyMode: ReplyMode
  dedupeHash: string | null
  /**
   * What of the notification did not go out (files that failed to upload, text cut short), as told
   * to the agent; told again when a retry is deduplicated. Absent on notifications stored before
   * Orcagram kept them.
   */
  warnings?: string[]
  /**
   * How many of `messageIds` are parts of the text (the first ones, plus any posted later to finish
   * a text cut short); the rest are files. Absent on notifications stored before Orcagram kept it.
   */
  textParts?: number
  status: NotificationStatus
  createdAt: number
  expiresAt: number | null
  answer: Answer | null
  answeredAt: number | null
  /** When the answer reached the agent (returned by get_reply or typed into the terminal). */
  answerConsumedAt: number | null
  answerConsumedVia: 'returned' | 'terminal' | null
}

export type DeliveryStatus =
  'draft' | 'queued' | 'delivering' | 'delivered' | 'failed' | 'cancelled' | 'unknown'
export type DeliveryOrigin = 'reply' | 'message' | 'button' | 'voice' | 'answer' | 'launch'

/** A message from the user on its way to an agent. */
export interface StoredDelivery {
  id: string
  status: DeliveryStatus
  origin: DeliveryOrigin
  text: string
  files: string[]
  threadId: number | null
  sourceMessageId: number | null
  /** The message the user replied to (routes the delivery after a choice or confirmation). */
  replyToMessageId: number | null
  /** The question this delivery answers (answers typed into the terminal for `ask_user`). */
  notificationId: string | null
  projectId: string | null
  sessionId: string | null
  agentType: string | null
  paneKey: string | null
  terminalHandle: string | null
  incarnationId: string | null
  reason: string | null
  attempts: number
  hostRequestId: string | null
  stages: string[]
  /** Bot message that shows this delivery's interactive status (choice, queue, failure). */
  statusMessageId: number | null
  /**
   * When the agent's answer to it was settled: posted back to Telegram, or found to predate
   * Orcagram watching the session. Null while Orcagram waits for the turn that takes it.
   */
  answeredAt: number | null
  createdAt: number
  updatedAt: number
}

export type ActionKind =
  | 'answer'
  | 'route'
  | 'cancel_draft'
  | 'launch'
  | 'resume'
  | 'retarget'
  | 'send_now'
  | 'cancel_delivery'
  | 'confirm'
  | 'command'
  | 'voice_send'
  | 'voice_edit'
  | 'voice_cancel'

/** One-time inline button. Using one button of a group invalidates the whole group. */
export interface StoredAction {
  id: string
  groupId: string
  kind: ActionKind
  label: string
  payload: Record<string, unknown>
  createdAt: number
  expiresAt: number
  usedAt: number | null
  messageId: number | null
}

export interface AuditEntry {
  at: number
  event: string
  details: Record<string, unknown>
}

export interface Store {
  // projects & topics
  getProject(id: string): StoredProject | null
  getProjectByThread(threadId: number): StoredProject | null
  listProjects(): StoredProject[]
  saveProject(project: StoredProject): void
  /**
   * Gives a project a new id, everywhere it is recorded: the project itself, its sessions, message
   * bindings, notifications, deliveries and buttons. Throws when `to` is a known project already.
   */
  changeProjectId(from: string, to: string): void

  // sessions
  getSession(sessionId: string): StoredSession | null
  listSessions(filter?: { live?: boolean; projectId?: string }): StoredSession[]
  saveSession(session: StoredSession): void
  /**
   * Deletes sessions that are not live and ended before `before` (sessions without `endedAt`: last
   * seen before it); returns how many.
   */
  pruneSessions(before: number): number

  // message bindings
  saveBinding(binding: MessageBinding): void
  getBinding(messageId: number): MessageBinding | null
  /**
   * Deletes bindings created before `before`, except those of a notification that is still `open`
   * (an unanswered question stays answerable); returns how many were deleted.
   */
  pruneBindings(before: number): number

  // notifications & questions
  saveNotification(notification: StoredNotification): void
  getNotification(id: string): StoredNotification | null
  findRecentByDedupe(dedupeHash: string, since: number): StoredNotification | null
  listOpenQuestions(): StoredNotification[]
  /** Deletes notifications created before `before` that are not `open`; returns how many. */
  pruneNotifications(before: number): number

  // deliveries
  saveDelivery(delivery: StoredDelivery): void
  getDelivery(id: string): StoredDelivery | null
  listDeliveries(filter: {
    status?: DeliveryStatus[]
    sessionId?: string
    projectId?: string
    /** Only deliveries created at or after this time. */
    since?: number
  }): StoredDelivery[]
  /** Deletes deliveries in one of `statuses` last updated before `before`; returns how many. */
  pruneDeliveries(before: number, statuses: readonly DeliveryStatus[]): number

  // one-time actions
  saveAction(action: StoredAction): void
  getAction(id: string): StoredAction | null
  /** Marks every action of the group used; returns false when the group was already used. */
  consumeActionGroup(groupId: string, at: number): boolean
  pruneActions(before: number): void

  // update de-duplication and poll offset
  markUpdateProcessed(updateId: number, at: number): boolean
  pruneProcessedUpdates(before: number): void
  getState<T>(key: string): T | null
  setState<T>(key: string, value: T | null): void
  /** Keys of the state entries whose key starts with `prefix`. */
  listStateKeys(prefix: string): string[]

  audit(entry: AuditEntry): void
  recentAudit(limit: number): AuditEntry[]

  /** Runs `fn` atomically (a SQLite transaction; a plain call in memory). */
  transaction<T>(fn: () => T): T
}
