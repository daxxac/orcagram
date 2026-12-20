import type { AgentState } from '@orcagram/shared'
import { truncate } from '@orcagram/shared'

interface AgentStyle {
  emoji: string
  name: string
}

/** Colour per agent family, as in the routing keyboard: 🟣 Claude · ⚪ Codex · 🔵 Gemini. */
const AGENTS: Record<string, AgentStyle> = {
  claude: { emoji: '🟣', name: 'Claude Code' },
  'claude-agent-teams': { emoji: '🟣', name: 'Claude Teams' },
  openclaude: { emoji: '🟣', name: 'OpenClaude' },
  codex: { emoji: '⚪', name: 'Codex' },
  antigravity: { emoji: '🔵', name: 'Antigravity' },
  gemini: { emoji: '🔵', name: 'Gemini' },
  cursor: { emoji: '⚫', name: 'Cursor' },
  grok: { emoji: '🟤', name: 'Grok' },
  opencode: { emoji: '🟠', name: 'OpenCode' },
  opencode2: { emoji: '🟠', name: 'OpenCode' },
  openclaw: { emoji: '🦞', name: 'OpenClaw' },
  rovo: { emoji: '🔷', name: 'Rovo Dev' },
  copilot: { emoji: '⚫', name: 'Copilot' },
  devin: { emoji: '🟤', name: 'Devin' },
  'qwen-code': { emoji: '🟠', name: 'Qwen Code' },
  kiro: { emoji: '🔶', name: 'Kiro' },
  terminal: { emoji: '🖥', name: 'Terminal' },
}

export function agentStyle(agentType: string | null | undefined): AgentStyle {
  if (!agentType) return AGENTS.terminal!
  const known = AGENTS[agentType]
  if (known) return known
  const pretty = agentType.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
  return { emoji: '🤖', name: pretty }
}

export interface AgentLabelInput {
  agentType: string | null
  branch: string | null
  title?: string | null
  /** Include the session title to tell apart two agents of one type on one branch. */
  withTitle?: boolean
  /** Lead with the agent family colour (off in lists that already lead with a state dot). */
  withEmoji?: boolean
}

/** Plain-text label like `🟣 Claude Code · feature/auth`, used on buttons and in lists. */
export function agentLabel(input: AgentLabelInput, maxLength = 60): string {
  const style = agentStyle(input.agentType)
  const parts = [input.withEmoji === false ? style.name : `${style.emoji} ${style.name}`]
  if (input.branch) parts.push(input.branch)
  if (input.withTitle && input.title) parts.push(`«${truncate(input.title, 28)}»`)
  return truncate(parts.join(' · '), maxLength)
}

export const STATE_EMOJI: Record<AgentState, string> = {
  working: '🟢',
  blocked: '🟠',
  waiting: '🟡',
  done: '⚪',
}

/** Whether an agent state means "the human is needed". */
export function needsHuman(state: AgentState): boolean {
  return state === 'waiting' || state === 'blocked'
}
