import type { Logger, ProjectMode, SyncReport } from '@orcagram/shared'
import { errorMessage, isOrcagramError, KeyedMutex, OrcagramError, truncate } from '@orcagram/shared'
import { globMatch, type OrcagramConfig } from './config.js'
import type { AgentHost, HostProject } from './ports/agent-host.js'
import type { Messenger } from './ports/messenger.js'
import type { Store, StoredProject } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'

/** Keyword → emoji, first match wins. Only generic words: no project names. */
const KEYWORD_EMOJI: ReadonlyArray<readonly [RegExp, string]> = [
  [/garmin|watch|wear/i, '⌚'],
  [/phone|call|dial|voip/i, '📞'],
  [/\bml\b|-ml\b|ml-|\bai\b|neural|detector|vision|inference|train/i, '🧠'],
  [/plant|garden|flora|leaf|grow/i, '🌱'],
  [/house|home|apartment|flat/i, '🏠'],
  [/video|film|movie|reel|edit/i, '🎬'],
  [/3d|blender|mesh|render/i, '🧊'],
  [/genealog|family|gens|ancest|tree/i, '🌳'],
  [/paper|doc|book|journal|blog|write/i, '📄'],
  [/game|cows|bulls|puzzle|play|quiz/i, '🎮'],
  [/baby|sleep|kid|child|parent/i, '👶'],
  [/astro|star|space|cosmo|orbit/i, '🔭'],
  [/money|pay|finance|budget|bank|invoice|price/i, '💰'],
  [/shop|store|market|commerce/i, '🛍'],
  [/photo|image|pict|camera|pixel/i, '📷'],
  [/music|audio|sound|voice/i, '🎵'],
  [/map|geo|travel|trip/i, '🗺'],
  [/mail|email|inbox/i, '✉️'],
  [/\bcv\b|resume|portfolio/i, '📇'],
  [/admin|dashboard|panel|console/i, '🛠'],
  [/creative|design|studio|art/i, '🎨'],
  [/secret|private|vault/i, '🔒'],
  [/food|recipe|cook|kitchen|mise/i, '🍳'],
  [/bot\b|bots\b|-bot|bot-/i, '🤖'],
  [/agent|orca|whale/i, '🐋'],
  [/chat|message|telegram|social/i, '💬'],
  [/learn|study|school|lang|hebrew|edu/i, '🎓'],
  [/health|med|fit|sport|run/i, '💪'],
  [/conflict|merge|git/i, '🔀'],
]

const FALLBACK_EMOJI = ['🔷', '🔶', '🟪', '🟩', '🟦', '🟧', '💠', '🌀', '✳️', '🧩', '🪐', '🧭']

function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function pickEmoji(projectId: string, name: string): string {
  for (const [pattern, emoji] of KEYWORD_EMOJI) if (pattern.test(name)) return emoji
  return FALLBACK_EMOJI[hash(projectId) % FALLBACK_EMOJI.length]!
}

/** A short qualifier that tells apart two projects with one name: the repo owner or the parent folder. */
export function disambiguator(project: Pick<HostProject, 'id' | 'paths'>): string {
  const gh = /^[a-z]+:([^/]+)\/[^/]+$/i.exec(project.id)
  if (gh?.[1]) return gh[1]
  const path = project.paths[0]
  if (path) {
    const parts = path.split(/[\\/]/).filter(Boolean)
    if (parts.length >= 2) return parts[parts.length - 2]!
  }
  return project.id.slice(-6)
}

export interface TopicTitleInput {
  project: Pick<HostProject, 'id' | 'name' | 'paths'>
  emoji: string | null
  duplicateName: boolean
  useEmoji: boolean
}

export function topicTitle(input: TopicTitleInput): string {
  const base = input.duplicateName
    ? `${input.project.name} (${disambiguator(input.project)})`
    : input.project.name
  const withEmoji = input.useEmoji && input.emoji ? `${input.emoji} ${base}` : base
  return truncate(withEmoji, 128)
}

export interface TopicServiceDeps {
  store: Store
  messenger: Messenger
  host: AgentHost
  config: OrcagramConfig
  logger: Logger
  clock: Clock
  /** Aborted when the engine stops: no topic is created or renamed after that. */
  signal: AbortSignal
  /** The host gave a project a new id: whoever keeps settings by project id moves them over. */
  onProjectIdChanged: (from: string, to: string) => void
}

export class TopicService {
  private syncing: Promise<SyncReport> | null = null
  private readonly creating = new KeyedMutex()
  /** Telegram's flood control asked to pause topic changes until then (epoch ms). */
  private floodUntil = 0

  /** When topic changes may resume after a Telegram rate limit, or null when not limited. */
  resumeAt(): number | null {
    return this.floodUntil > this.deps.clock.now() ? this.floodUntil : null
  }

  /** Remembers Telegram's retry_after so no further topic calls are made before it passes. */
  private noteFlood(err: unknown): boolean {
    if (!isOrcagramError(err, 'rate_limited')) return false
    const seconds = Number(err.details?.retryAfter) || 60
    this.floodUntil = Math.max(this.floodUntil, this.deps.clock.now() + seconds * 1000)
    this.deps.logger.info('Telegram rate limit: topic changes resume later', { retryAfterSec: seconds })
    return true
  }

  private floodError(): OrcagramError {
    const seconds = Math.ceil((this.floodUntil - this.deps.clock.now()) / 1000)
    return new OrcagramError(
      'rate_limited',
      `Telegram asked to wait ${seconds}s before creating more topics`,
      {
        retryAfter: seconds,
      },
    )
  }

  constructor(private readonly deps: TopicServiceDeps) {}

  /** Mode precedence: config.json override > explicit user choice > config rules > default. */
  resolveMode(projectId: string, name: string, stored: StoredProject | null): ProjectMode {
    const { config } = this.deps
    const override = config.projects[projectId]?.mode
    if (override) return override
    if (stored?.userMode) return stored.userMode
    for (const rule of config.topics.rules) {
      if (rule.mode && (globMatch(rule.match, projectId) || globMatch(rule.match, name))) return rule.mode
    }
    return config.topics.defaultMode
  }

  resolveEmoji(projectId: string, name: string, stored: StoredProject | null): string {
    const { config } = this.deps
    const override = config.projects[projectId]?.emoji
    if (override) return override
    if (stored?.emoji) return stored.emoji
    for (const rule of config.topics.rules) {
      if (rule.emoji && (globMatch(rule.match, projectId) || globMatch(rule.match, name))) return rule.emoji
    }
    return pickEmoji(projectId, name)
  }

  titleFor(project: StoredProject, duplicateName: boolean): string {
    return topicTitle({
      project: { id: project.id, name: project.name, paths: project.paths },
      emoji: this.resolveEmoji(project.id, project.name, project),
      duplicateName,
      useEmoji: this.deps.config.topics.emojis,
    })
  }

  private duplicateNames(projects: Array<{ id: string; name: string; removed?: boolean }>): Set<string> {
    const counts = new Map<string, number>()
    for (const p of projects) {
      if (p.removed) continue
      const key = p.name.trim().toLowerCase()
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k))
  }

  isDuplicateName(name: string): boolean {
    return this.duplicateNames(this.deps.store.listProjects()).has(name.trim().toLowerCase())
  }

  /**
   * The stored project that `hp`, an id not seen before, continues. A host may give a project a new
   * id while it stays the same project: Orca's `repo:<uuid>` turns into `github:owner/repo` once the
   * repository gets a remote, and changes again with the remote. It is the same project when the
   * host no longer reports the old id and a repository, or a checkout on disk, is in both.
   */
  private predecessorOf(hp: HostProject, reported: ReadonlySet<string>): StoredProject | null {
    const shares = (a: readonly string[], b: readonly string[]) => a.some((x) => b.includes(x))
    const candidates = this.deps.store
      .listProjects()
      .filter((p) => !reported.has(p.id) && (shares(p.repoIds, hp.repoIds) || shares(p.paths, hp.paths)))
    // Several repositories can end up in one project: it goes on in the topic used last.
    candidates.sort(
      (a, b) =>
        Number(b.threadId !== null) - Number(a.threadId !== null) ||
        Number(a.removed) - Number(b.removed) ||
        b.lastSeenAt - a.lastSeenAt,
    )
    return candidates[0] ?? null
  }

  /** Moves a project, its topic and everything recorded about it to the id the host uses now. */
  private changeId(project: StoredProject, hp: HostProject): void {
    const { store, clock, logger } = this.deps
    const details = { from: project.id, to: hp.id, threadId: project.threadId }
    const emoji = this.resolveEmoji(project.id, project.name, project)
    const next = this.resolveEmoji(hp.id, hp.name, project)
    store.transaction(() => {
      store.changeProjectId(project.id, hp.id)
      // An emoji picked by the id would change with it: the topic keeps the one it is known by.
      if (next !== emoji && next === pickEmoji(hp.id, hp.name))
        store.saveProject({ ...project, id: hp.id, emoji })
      this.deps.onProjectIdChanged(project.id, hp.id)
      store.audit({ at: clock.now(), event: 'project.id_changed', details })
    })
    logger.info('the host gave a project a new id; it keeps its topic', details)
  }

  /**
   * Records a project the host reported (without touching Telegram), one of those it reports now
   * (`reported`: their ids). A project the host renamed to a new id stays the project it was.
   */
  async upsertFromHost(hp: HostProject, reported: ReadonlySet<string>): Promise<StoredProject> {
    const { store, clock } = this.deps
    const predecessor = store.getProject(hp.id) ? null : this.predecessorOf(hp, reported)
    if (predecessor) {
      // Behind a topic being created for the old id, so that topic moves along.
      await this.creating.run(predecessor.id, async () => {
        const current = store.getProject(predecessor.id)
        if (current && !store.getProject(hp.id)) this.changeId(current, hp)
      })
    }
    const now = clock.now()
    const stored = store.getProject(hp.id)
    const project: StoredProject = stored
      ? {
          ...stored,
          name: hp.name,
          repoIds: hp.repoIds,
          paths: hp.paths,
          hidden: hp.hidden ?? stored.hidden,
          removed: false,
          lastSeenAt: now,
        }
      : {
          id: hp.id,
          repoIds: hp.repoIds,
          name: hp.name,
          mode: 'topic',
          userMode: null,
          emoji: null,
          removed: false,
          hidden: hp.hidden ?? false,
          paths: hp.paths,
          firstSeenAt: now,
          lastSeenAt: now,
          threadId: null,
          topicTitle: null,
          topicTitleLocked: false,
          topicCreatedBy: null,
        }
    project.mode = this.resolveMode(project.id, project.name, project)
    store.saveProject(project)
    return project
  }

  /** Makes sure a project in `topic` mode has a topic; returns its thread id (null → General). */
  async ensureTopic(projectId: string): Promise<number | null> {
    const project = this.deps.store.getProject(projectId)
    if (project?.mode !== 'topic') return null
    if (project.threadId !== null) return project.threadId
    const title = this.titleFor(project, this.isDuplicateName(project.name))
    return (await this.createTopic(projectId, title)).threadId
  }

  /**
   * Creates the project's topic unless one exists. Serialized per project: a sync and messages
   * from several agents of a new project can ask at the same moment, and must get one topic.
   */
  private createTopic(projectId: string, title: string): Promise<{ threadId: number; created: boolean }> {
    return this.creating.run(projectId, async () => {
      const { store, messenger, logger, clock } = this.deps
      const existing = store.getProject(projectId)?.threadId
      if (existing != null) return { threadId: existing, created: false }
      if (this.resumeAt() !== null) throw this.floodError()
      let threadId: number
      try {
        threadId = await messenger.createThread(title, hash(projectId))
      } catch (err) {
        this.noteFlood(err)
        throw err
      }
      const fresh = store.getProject(projectId)
      if (fresh)
        store.saveProject({
          ...fresh,
          threadId,
          topicTitle: title,
          topicCreatedBy: 'orcagram',
          topicTitleLocked: false,
        })
      store.audit({ at: clock.now(), event: 'topic.created', details: { projectId, threadId } })
      logger.info('topic created', { projectId, threadId })
      return { threadId, created: true }
    })
  }

  /** The topic was deleted in Telegram: forget it so the next message recreates it. */
  forgetTopic(projectId: string): void {
    const project = this.deps.store.getProject(projectId)
    if (!project) return
    this.deps.store.saveProject({
      ...project,
      threadId: null,
      topicTitle: null,
      topicCreatedBy: null,
      topicTitleLocked: false,
    })
  }

  /** A person renamed a topic: remember the title and stop renaming it automatically. */
  onThreadRenamed(threadId: number, title: string): boolean {
    const project = this.deps.store.getProjectByThread(threadId)
    if (!project) return false
    this.deps.store.saveProject({ ...project, topicTitle: title, topicTitleLocked: true })
    return true
  }

  bindThread(projectId: string, threadId: number, title: string | null): StoredProject {
    const { store } = this.deps
    const project = store.getProject(projectId)
    if (!project) throw new Error(`Unknown project ${projectId}`)
    const previous = store.getProjectByThread(threadId)
    if (previous && previous.id !== projectId) {
      store.saveProject({
        ...previous,
        threadId: null,
        topicTitle: null,
        topicCreatedBy: null,
        topicTitleLocked: false,
      })
    }
    const bound: StoredProject = {
      ...project,
      userMode: 'topic',
      mode: 'topic',
      threadId,
      topicTitle: title ?? project.topicTitle,
      topicTitleLocked: true,
      topicCreatedBy: 'manual',
    }
    store.saveProject(bound)
    return bound
  }

  sync(): Promise<SyncReport> {
    if (!this.syncing) {
      this.syncing = this.runSync().finally(() => {
        this.syncing = null
      })
    }
    return this.syncing
  }

  private async runSync(): Promise<SyncReport> {
    const { host, store, messenger, config, logger, clock } = this.deps
    const report: SyncReport = {
      projectsSeen: 0,
      topicsCreated: [],
      topicsRenamed: [],
      projectsRemoved: [],
      skipped: [],
      errors: [],
    }
    const hostProjects = await host.listProjects()
    report.projectsSeen = hostProjects.length
    const seen = new Set(hostProjects.map((hp) => hp.id))
    const duplicates = this.duplicateNames(hostProjects)

    for (const hp of hostProjects) {
      if (this.deps.signal.aborted) return report
      const project = await this.upsertFromHost(hp, seen)
      if (project.mode !== 'topic') {
        report.skipped.push({ project: project.name, reason: `mode ${project.mode}` })
        continue
      }
      const title = this.titleFor(project, duplicates.has(project.name.trim().toLowerCase()))
      if (project.threadId === null && config.topics.create !== 'eager') {
        report.skipped.push({ project: project.name, reason: 'created on first message' })
        continue
      }
      const rename = project.threadId !== null && !project.topicTitleLocked && project.topicTitle !== title
      if (project.threadId !== null && !rename) continue
      if (this.resumeAt() !== null) {
        report.skipped.push({ project: project.name, reason: 'Telegram rate limit; continues shortly' })
        continue
      }
      try {
        if (project.threadId === null) {
          if ((await this.createTopic(project.id, title)).created) report.topicsCreated.push(title)
        } else {
          await messenger.renameThread(project.threadId, title)
          store.saveProject({ ...project, topicTitle: title })
          report.topicsRenamed.push(title)
        }
      } catch (err) {
        if (this.noteFlood(err)) {
          report.skipped.push({ project: project.name, reason: 'Telegram rate limit; continues shortly' })
          continue
        }
        if (isOrcagramError(err, 'not_found') && project.threadId !== null) {
          // The topic was deleted in Telegram; it is recreated on the next sync or message.
          this.forgetTopic(project.id)
          report.errors.push({
            project: project.name,
            error: 'topic was deleted in Telegram; it will be recreated',
          })
        } else {
          report.errors.push({ project: project.name, error: errorMessage(err) })
        }
        logger.warn('topic sync failed', { projectId: project.id, err })
      }
    }

    // A host that lists nothing is far more likely broken than empty: never mass-remove on that.
    if (hostProjects.length > 0) {
      for (const stored of store.listProjects()) {
        if (!seen.has(stored.id) && !stored.removed) {
          store.saveProject({ ...stored, removed: true })
          report.projectsRemoved.push(stored.name)
        }
      }
    }
    store.setState('lastSync', { at: clock.now(), report })
    logger.info('sync finished', {
      seen: report.projectsSeen,
      created: report.topicsCreated.length,
      renamed: report.topicsRenamed.length,
      removed: report.projectsRemoved.length,
      errors: report.errors.length,
    })
    return report
  }
}
