import type { NotificationType } from '@orcagram/shared'
import type { Strings } from '../i18n.js'
import { agentStyle } from './agents.js'
import { mdCode, mdEscape } from './markdown.js'

export interface CardInput {
  type: NotificationType
  title: string | null
  body: string
  agentType: string | null
  branch: string | null
  sessionTitle: string | null
  /** Shown when the card is posted outside the project's own topic (General). */
  projectName: string | null
  /** Distinguish two agents of one type on one branch by their session title. */
  showSessionTitle: boolean
  routable: boolean
  hasButtons: boolean
  replyMode: 'terminal' | 'return'
  /** The agent's own words from its conversation: the header, then the text, no type line. */
  relayed: boolean
}

/**
 * Notification card, e.g.
 *
 *   🟣 **Claude Code** · `feature/stripe`
 *   ❓ **Decision needed** — Payment integration
 *
 *   Stripe integration is ready. Fix the webhook retry before deploying?
 */
export function renderCard(s: Strings, card: CardInput): string {
  const style = agentStyle(card.agentType)
  const header: string[] = [`${style.emoji} **${mdEscape(style.name)}**`]
  if (card.branch) header.push(mdCode(card.branch))
  if (card.showSessionTitle && card.sessionTitle) header.push(`_${mdEscape(card.sessionTitle.slice(0, 40))}_`)
  if (card.projectName) header.push(mdEscape(card.projectName))

  const body = card.body.trim()
  if (card.relayed) return [header.join(' · '), body].join('\n')
  const typeLine = card.title ? `${s.type[card.type]} — ${mdEscape(card.title)}` : s.type[card.type]
  const parts = [header.join(' · '), typeLine]
  if (body) parts.push('', body)

  const asks = card.type === 'question' || card.type === 'approval'
  if (asks) {
    parts.push('')
    if (!card.routable) parts.push(s.notRoutable)
    else parts.push(card.hasButtons ? s.answerHint : s.replyHint)
  }
  return parts.join('\n')
}

/** Default silence per type, overridden by priority and explicit flags. */
export function isSilent(options: {
  type: NotificationType
  priority: 'low' | 'normal' | 'high'
  explicit: boolean | undefined
  silentTypes: readonly NotificationType[]
  muted: boolean
}): boolean {
  if (options.explicit !== undefined) return options.explicit || options.muted
  if (options.muted) return true
  if (options.priority === 'high') return false
  if (options.priority === 'low') return true
  return options.silentTypes.includes(options.type)
}
