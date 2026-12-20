import type { WaitingItem } from '@orcagram/shared'
import { formatDuration } from '@orcagram/shared'
import { agentLabel, agentStyle, needsHuman, STATE_EMOJI } from './format/agents.js'
import { mdEscape, mdLink, plainSnippet } from './format/markdown.js'
import type { Strings } from './i18n.js'
import type { Messenger } from './ports/messenger.js'
import type { Store, StoredNotification, StoredProject, StoredSession } from './ports/store.js'

export interface ViewDeps {
  store: Store
  messenger: Messenger
  strings: () => Strings
  now: () => number
  timeZone?: string
}

function projectLabel(deps: ViewDeps, project: StoredProject | null): string {
  if (!project) return mdEscape('—')
  const title = project.topicTitle ?? project.name
  const link = project.threadId !== null ? deps.messenger.threadLink(project.threadId) : null
  return link ? `**${mdLink(title, link)}**` : `**${mdEscape(title)}**`
}

function openQuestionsBySession(store: Store): Map<string, StoredNotification[]> {
  const map = new Map<string, StoredNotification[]>()
  for (const q of store.listOpenQuestions()) {
    if (!q.sessionId) continue
    const list = map.get(q.sessionId) ?? []
    list.push(q)
    map.set(q.sessionId, list)
  }
  return map
}

export function sessionLine(
  deps: ViewDeps,
  s: StoredSession,
  extras: { questions?: StoredNotification[]; queued?: number; withTitle?: boolean } = {},
): string {
  const st = deps.strings()
  const questions = extras.questions ?? []
  const state = questions.length > 0 && s.state === 'done' ? 'waiting' : s.state
  const label = agentLabel({
    agentType: s.agentType,
    branch: s.branch,
    title: s.title,
    withTitle: extras.withTitle,
    withEmoji: false,
  })
  let line = `${STATE_EMOJI[state]} ${mdEscape(label)}`
  const notes: string[] = []
  if (s.state !== 'done') notes.push(st.state[s.state])
  for (const q of questions.slice(0, 2)) {
    const first = q.messageIds[0]
    const link = first !== undefined ? deps.messenger.messageLink(first, q.threadId) : null
    const label = `❓ ${plainSnippet(q.title ?? q.body, 32)}`
    notes.push(link ? mdLink(label, link) : mdEscape(label))
  }
  if (extras.queued) notes.push(`✍ ${extras.queued}`)
  if (notes.length) line += ` — ${notes.join(' · ')}`
  return line
}

export interface Dashboard {
  markdown: string
  /** Hash of the content without the timestamp: edit only when it changes. */
  contentKey: string
  counts: { working: number; waiting: number; idle: number }
}

export function renderDashboard(deps: ViewDeps): Dashboard {
  const st = deps.strings()
  const { store } = deps
  const live = store.listSessions({ live: true }).filter((s) => s.kind === 'terminal' || s.kind === 'chat')
  const questions = openQuestionsBySession(store)
  const queued = new Map<string, number>()
  for (const d of store.listDeliveries({ status: ['queued'] })) {
    if (d.sessionId && d.origin !== 'answer') queued.set(d.sessionId, (queued.get(d.sessionId) ?? 0) + 1)
  }

  let working = 0
  let waiting = 0
  let idle = 0
  const rank = (s: StoredSession) =>
    needsHuman(s.state) || questions.has(s.sessionId) ? 0 : s.state === 'working' ? 1 : 2
  for (const s of live) {
    const r = rank(s)
    if (r === 0) waiting++
    else if (r === 1) working++
    else idle++
  }

  const byProject = new Map<string, StoredSession[]>()
  for (const s of live) {
    const key = s.projectId ?? ''
    const list = byProject.get(key) ?? []
    list.push(s)
    byProject.set(key, list)
  }
  const groups = [...byProject.entries()]
    .map(([projectId, sessions]) => ({
      project: projectId ? store.getProject(projectId) : null,
      sessions: sessions.sort((a, b) => rank(a) - rank(b) || (a.branch ?? '').localeCompare(b.branch ?? '')),
      best: Math.min(...sessions.map(rank)),
    }))
    .sort((a, b) => a.best - b.best || (a.project?.name ?? '').localeCompare(b.project?.name ?? ''))

  const lines: string[] = [st.dashboardTitle, '', st.dashboardCounts(working, waiting, idle)]
  if (groups.length === 0) lines.push('', st.dashboardEmpty)
  for (const group of groups) {
    lines.push('', projectLabel(deps, group.project))
    for (const s of group.sessions) {
      const sameKind =
        group.sessions.filter((x) => x.agentType === s.agentType && x.branch === s.branch).length > 1
      lines.push(
        sessionLine(deps, s, {
          questions: questions.get(s.sessionId),
          queued: queued.get(s.sessionId),
          withTitle: sameKind,
        }),
      )
    }
  }
  const contentKey = lines.join('\n')
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: deps.timeZone,
  }).format(new Date(deps.now()))
  lines.push('', st.dashboardUpdated(time))
  return { markdown: lines.join('\n'), contentKey, counts: { working, waiting, idle } }
}

export function collectWaiting(deps: ViewDeps): WaitingItem[] {
  const { store, messenger } = deps
  const items: Array<WaitingItem & { at: number }> = []
  const withQuestion = new Set<string>()
  for (const q of store.listOpenQuestions()) {
    const session = q.sessionId ? store.getSession(q.sessionId) : null
    if (session && !session.live) continue
    if (q.sessionId) withQuestion.add(q.sessionId)
    const project = q.projectId ? store.getProject(q.projectId) : null
    const first = q.messageIds[0]
    items.push({
      kind: q.type === 'approval' ? 'approval' : 'question',
      projectName: project?.topicTitle ?? project?.name ?? null,
      agentLabel: agentLabel({ agentType: q.agentType, branch: q.branch }),
      branch: q.branch,
      summary: plainSnippet(q.title ? `${q.title}: ${q.body}` : q.body, 90),
      link: first !== undefined ? messenger.messageLink(first, q.threadId) : null,
      since: new Date(q.createdAt).toISOString(),
      at: q.createdAt,
    })
  }
  for (const s of store.listSessions({ live: true })) {
    if (!needsHuman(s.state) || withQuestion.has(s.sessionId)) continue
    const project = s.projectId ? store.getProject(s.projectId) : null
    items.push({
      kind: s.state === 'blocked' ? 'agent_blocked' : 'agent_waiting',
      projectName: project?.topicTitle ?? project?.name ?? null,
      agentLabel: agentLabel({ agentType: s.agentType, branch: s.branch }),
      branch: s.branch,
      summary: plainSnippet(s.lastAssistantMessage ?? s.title ?? '', 90),
      link: project?.threadId != null ? messenger.threadLink(project.threadId) : null,
      since: new Date(s.stateChangedAt).toISOString(),
      at: s.stateChangedAt,
    })
  }
  return items.sort((a, b) => a.at - b.at).map(({ at: _at, ...item }) => item)
}

export function renderWaiting(deps: ViewDeps, items: WaitingItem[]): string {
  const st = deps.strings()
  if (items.length === 0) return `${st.waitingTitle}\n\n${st.waitingEmpty}`
  const lines = [`${st.waitingTitle} (${items.length})`, '']
  items.forEach((item, i) => {
    const age = formatDuration(deps.now() - Date.parse(item.since))
    const what =
      item.kind === 'question' || item.kind === 'approval'
        ? `${item.kind === 'approval' ? '🔐' : '❓'} ${item.summary || st.waitingQuestion}`
        : `${item.kind === 'agent_blocked' ? '🟠' : '🟡'} ${st.waitingDialog}${item.summary ? `: ${item.summary}` : ''}`
    const project = item.projectName ? `${mdEscape(item.projectName)} · ` : ''
    const body = item.link ? mdLink(what, item.link) : mdEscape(what)
    lines.push(`${i + 1}. ${project}${mdEscape(item.agentLabel)}\n    ${body} · _${age}_`)
  })
  return lines.join('\n')
}

export function agentName(agentType: string | null): string {
  return agentStyle(agentType).name
}
