import type { AgentState, NotificationType } from '@orcagram/shared'
import type { Locale } from './config.js'

/** All user-facing strings. Values are Markdown fragments; interpolated names are pre-escaped by callers. */
export interface Strings {
  type: Record<NotificationType, string>
  state: Record<AgentState, string>
  replyHint: string
  answerHint: string
  notRoutable: string
  pickAgent: string
  cancel: string
  cancelled: string
  noLiveAgents(project: string): string
  launchOffer: string
  launched(agent: string, withPrompt: boolean): string
  launchFailed(reason: string): string
  queuedBusy(agent: string): string
  queuedDialog(agent: string): string
  queuedHostDown: string
  sendNow: string
  showScreen: string
  sessionEnded(agent: string): string
  sessionReplaced(agent: string): string
  resume: string
  resumeUnsupported: string
  resumed(agent: string): string
  resumeNoReport(agent: string): string
  notWaiting: string
  otherAgent: string
  newSession: string
  deliveryFailed(reason: string): string
  deliveryUnknown: string
  questionClosed(status: string): string
  questionExpired: string
  answerUndelivered(subject: string): string
  notFromAgent: string
  chatAgentUnsupported: string
  generalHint: string
  actionExpired: string
  actionUsed: string
  tooLateToCancel: string
  agentGone(agent: string): string
  unknownCommand(cmd: string): string
  commandNeedsTopic: string
  help: string
  dashboardTitle: string
  dashboardCounts(working: number, waiting: number, idle: number): string
  dashboardUpdated(time: string): string
  dashboardEmpty: string
  refresh: string
  whoIsWaiting: string
  waitingTitle: string
  waitingEmpty: string
  waitingQuestion: string
  waitingDialog: string
  statusTitle(project: string): string
  allTitle: string
  noAgentsShort: string
  queueTitle: string
  queueEmpty: string
  scopeAll: string
  syncDone(created: number, renamed: number, removed: number): string
  screenTitle(agent: string): string
  lastTitle(agent: string): string
  nothingYet: string
  stopPrompt(agent: string): string
  interruptTurn: string
  closeTerminal: string
  interrupted(agent: string): string
  closed(agent: string): string
  confirm: string
  chooseAgentFor(action: string): string
  newPrompt: string
  bindPrompt: string
  bound(project: string): string
  voiceRecognized: string
  voiceSend: string
  voiceEdit: string
  voiceEditPrompt: string
  voiceUnavailable: string
  voiceFailed(reason: string): string
  voiceTranscribing: string
  fileTooLarge(name: string, limitMb: number): string
  attachmentFailed(name: string, reason: string): string
  /** Plain text for the agent: an attachment of the message that did not arrive. */
  attachmentMissing(name: string, reason: string): string
  attachmentTooLarge(limitMb: number): string
  attachedFiles: string
  replyPrefix(snippet: string): string
  voicePrefix: string
  resumeList: string
  noEndedSessions: string
  connectOk(chatId: string): string
  hostUnavailable: string
  notSupported: string
  muteUsage: string
  mirrorUsage: string
  answerClipped: string
  bindNothing: string
  lastReply: string
  stopAgent: string
}

const en: Strings = {
  type: {
    success: '✅ **Done**',
    error: '❌ **Error**',
    warning: '⚠️ **Warning**',
    question: '❓ **Decision needed**',
    approval: '🔐 **Approval needed**',
    progress: '📊 **Progress**',
    info: 'ℹ️ **Info**',
  },
  state: { working: 'working', blocked: 'needs permission', waiting: 'waiting for input', done: 'idle' },
  replyHint: '_↩️ Reply to this message to answer the agent._',
  answerHint: '_↩️ Reply to this message or tap a button._',
  notRoutable: '_Not from an agent session — replies cannot be delivered._',
  pickAgent: 'Who should get this message?',
  cancel: '✖ Cancel',
  cancelled: '✖ Cancelled.',
  noLiveAgents: (p) => `No live agents in **${p}**.`,
  launchOffer: 'Start a new session with this message?',
  launched: (a, p) => (p ? `🚀 Started ${a}. The message goes in as its first prompt.` : `🚀 Started ${a}.`),
  launchFailed: (r) => `❌ Could not start the agent: ${r}`,
  queuedBusy: (a) => `✍️ ${a} is busy — the message is queued and goes out when the turn ends.`,
  queuedDialog: (a) =>
    `✍️ ${a} is waiting in its own dialog in the terminal (a permission or a question). The message is queued until that is answered.`,
  queuedHostDown: '✍️ Orca is not reachable right now — the message is queued.',
  sendNow: '⚡ Interrupt & send',
  showScreen: '📺 Screen',
  sessionEnded: (a) => `⚠️ The session ${a} has ended. The message was **not** sent.`,
  sessionReplaced: (a) => `⚠️ The terminal of ${a} now runs something else. The message was **not** sent.`,
  resume: '🔁 Resume',
  resumeUnsupported:
    'Resuming needs the Orcagram plugin for Orca: run `orcagram plugin install` on your Mac.',
  resumed: (a) => `🔁 Resumed ${a}.`,
  resumeNoReport: (a) => `⚠️ Resumed ${a}, but it has not reported in. The message was **not** sent.`,
  notWaiting: 'This message is no longer waiting: it was cancelled or sent.',
  otherAgent: '👥 Another agent',
  newSession: '🚀 New session',
  deliveryFailed: (r) => `❌ Not delivered: ${r}`,
  deliveryUnknown:
    '⚠️ Orcagram restarted while delivering this message, so delivery could not be confirmed. Check the agent with /screen before resending.',
  questionClosed: (s) => `_Question ${s}._`,
  questionExpired: '⌛ Expired, no answer',
  answerUndelivered: (s) =>
    `⚠️ Your answer to “${s}” was **not** delivered: Orcagram could not be sure which agent asked it.`,
  notFromAgent: 'This message is not linked to an agent session, so there is nobody to deliver a reply to.',
  chatAgentUnsupported:
    'Orca chat agents cannot receive messages from Telegram yet — only terminal agents can.',
  generalHint: 'Write in a project topic, or reply to an agent’s message. /help lists the commands.',
  actionExpired: 'This button has expired.',
  actionUsed: 'Already done.',
  tooLateToCancel: 'Already sent to the agent — too late to cancel.',
  agentGone: (a) => `⚠️ The session ${a} has already ended.`,
  unknownCommand: (c) => `Unknown command ${c}. /help lists the commands.`,
  commandNeedsTopic: 'Use this command inside a project topic.',
  help: [
    '**Orcagram** — your agents in Telegram.',
    '',
    '• **Reply** to an agent’s message to answer exactly that agent.',
    '• **Write** in a project topic: the message goes to its only live agent, or I ask whom to send it to.',
    '• **/new your message** starts a new session with it, whoever is already at work.',
    '• Send **voice**, photos or files — agents receive the text and file paths.',
    '',
    '/waiting — who is waiting for me',
    '/status — agents of this project · /all — every project',
    '/agents — agents with screen, last reply and stop buttons',
    '/new — new session · /stop — stop an agent · /resume — resume one',
    '/screen — terminal snapshot · /last — last reply',
    '/queue — queued messages',
    '/mute 1h · /unmute — notification sound',
    '/mirror on · /mirror off — every agent answer, or only answers to you',
    '/sync — sync projects and topics',
    '',
    'Agent slash commands: write `//compact` to send `/compact` to the agent.',
    '',
    "Reactions: 👀 received · ✍ waiting for the agent · 👍 delivered · 👌 done · 🙊 cancelled · 🤷 didn't work",
  ].join('\n'),
  dashboardTitle: '🐋 **Orcagram**',
  dashboardCounts: (w, q, i) => `🟢 ${w} working · 🟡 ${q} waiting · ⚪ ${i} idle`,
  dashboardUpdated: (t) => `_Updated ${t}_`,
  dashboardEmpty: '_No live agents._',
  refresh: '🔄 Refresh',
  whoIsWaiting: '🟡 Who’s waiting for me?',
  waitingTitle: '🟡 **Waiting for you**',
  waitingEmpty: 'Nobody is waiting for you. 🎉',
  waitingQuestion: 'question',
  waitingDialog: 'waiting in the terminal',
  statusTitle: (p) => `**${p}** — agents`,
  allTitle: '**All projects**',
  noAgentsShort: '_no live agents_',
  queueTitle: '**Queued messages**',
  queueEmpty: 'The queue is empty.',
  scopeAll: 'All projects',
  syncDone: (c, r, d) => `🔄 Synced: ${c} topic(s) created, ${r} renamed, ${d} project(s) gone.`,
  screenTitle: (a) => `📺 ${a} — screen`,
  lastTitle: (a) => `💬 ${a} — last reply`,
  nothingYet: '_Nothing yet._',
  stopPrompt: (a) => `Stop ${a}?`,
  interruptTurn: '⏸ Interrupt the turn',
  closeTerminal: '⏹ Close the terminal',
  interrupted: (a) => `⏸ Interrupt sent to ${a}.`,
  closed: (a) => `⏹ Closed the terminal of ${a}.`,
  confirm: '✅ Confirm',
  chooseAgentFor: (a) => `Choose an agent — ${a}:`,
  newPrompt: 'Which agent should I start?',
  bindPrompt: 'Bind this topic to a project:',
  bound: (p) => `🔗 This topic now belongs to **${p}**.`,
  voiceRecognized: '🎙 **Recognized:**',
  voiceSend: '✅ Send',
  voiceEdit: '✏️ Edit',
  voiceEditPrompt: 'Send the corrected text as a reply to this message.',
  voiceUnavailable: 'Voice messages are not set up. Run `orcagram voice setup` on the computer.',
  voiceFailed: (r) => `❌ Could not transcribe the voice message: ${r}`,
  voiceTranscribing: '🎙 Transcribing…',
  fileTooLarge: (n, l) => `📎 ${n} is larger than ${l} MB and was skipped.`,
  attachmentFailed: (n, r) => `📎 Could not download ${n}: ${r}. The message goes without it.`,
  attachmentMissing: (n, r) => `(Attachment "${n}" did not arrive: ${r})`,
  attachmentTooLarge: (l) => `larger than ${l} MB`,
  attachedFiles: 'Attached files (saved on this computer):',
  replyPrefix: (s) => `(Telegram reply to: "${s}")`,
  voicePrefix: '(Telegram voice message, transcribed)',
  resumeList: 'Recently ended sessions:',
  noEndedSessions: 'No recently ended sessions in this project.',
  connectOk: (c) => `✅ Orcagram is connected to this chat (\`${c}\`).`,
  hostUnavailable: '⚠️ Orca is not reachable right now.',
  notSupported: 'The agent host does not support this.',
  muteUsage: 'Usage: /mute 30m, /mute 2h or /mute 1d.',
  mirrorUsage:
    '/mirror on — every agent answer shows up in the topic; /mirror off — only answers to your messages.',
  answerClipped: '✂️ _Orca passed on only the start of this answer; it is whole in Orca._',
  bindNothing: 'Every project already has a topic. `/bind <project name>` moves one here.',
  lastReply: '💬 Last reply',
  stopAgent: '⏹ Stop',
}

const ru: Strings = {
  type: {
    success: '✅ **Готово**',
    error: '❌ **Ошибка**',
    warning: '⚠️ **Предупреждение**',
    question: '❓ **Нужно решение**',
    approval: '🔐 **Нужно разрешение**',
    progress: '📊 **Прогресс**',
    info: 'ℹ️ **Информация**',
  },
  state: { working: 'работает', blocked: 'ждёт разрешения', waiting: 'ждёт ответа', done: 'свободен' },
  replyHint: '_↩️ Ответь реплаем на это сообщение — ответ уйдёт агенту._',
  answerHint: '_↩️ Ответь реплаем или нажми кнопку._',
  notRoutable: '_Не из сессии агента — ответ доставить некому._',
  pickAgent: 'Кому отправить сообщение?',
  cancel: '✖ Отмена',
  cancelled: '✖ Отменено.',
  noLiveAgents: (p) => `В проекте **${p}** нет активных агентов.`,
  launchOffer: 'Запустить новую сессию с этим сообщением?',
  launched: (a, p) => (p ? `🚀 Запущен ${a}. Сообщение уйдёт первым промптом.` : `🚀 Запущен ${a}.`),
  launchFailed: (r) => `❌ Не удалось запустить агента: ${r}`,
  queuedBusy: (a) => `✍️ ${a} занят — сообщение в очереди, уйдёт после текущего хода.`,
  queuedDialog: (a) =>
    `✍️ ${a} ждёт ответа в своём диалоге в терминале (разрешение или вопрос). Сообщение в очереди, пока диалог не закрыт.`,
  queuedHostDown: '✍️ Orca сейчас недоступна — сообщение в очереди.',
  sendNow: '⚡ Прервать и отправить',
  showScreen: '📺 Экран',
  sessionEnded: (a) => `⚠️ Сессия ${a} завершена. Сообщение **не** отправлено.`,
  sessionReplaced: (a) => `⚠️ В терминале ${a} теперь другая сессия. Сообщение **не** отправлено.`,
  resume: '🔁 Возобновить',
  resumeUnsupported:
    'Для возобновления нужен плагин Orcagram для Orca: выполните `orcagram plugin install` на Mac.',
  resumed: (a) => `🔁 Сессия ${a} возобновлена.`,
  resumeNoReport: (a) =>
    `⚠️ Сессия ${a} возобновлена, но агент так и не отозвался. Сообщение **не** отправлено.`,
  notWaiting: 'Это сообщение уже не ждёт: его отменили или отправили.',
  otherAgent: '👥 Другому агенту',
  newSession: '🚀 Новая сессия',
  deliveryFailed: (r) => `❌ Не доставлено: ${r}`,
  deliveryUnknown:
    '⚠️ Orcagram перезапустился во время доставки — не могу подтвердить, что сообщение дошло. Проверь агента через /screen, прежде чем отправлять снова.',
  questionClosed: (s) => `_Вопрос ${s}._`,
  questionExpired: '⌛ Истёк, ответа нет',
  answerUndelivered: (s) =>
    `⚠️ Ответ на «${s}» **не** доставлен: Orcagram не смог точно определить, какой агент спрашивал.`,
  notFromAgent: 'Это сообщение не связано с сессией агента — ответ доставить некому.',
  chatAgentUnsupported: 'Чат-агенты Orca пока не принимают сообщения из Telegram — только терминальные.',
  generalHint: 'Пиши в топике проекта или отвечай реплаем на сообщение агента. Команды — /help.',
  actionExpired: 'Кнопка устарела.',
  actionUsed: 'Уже выполнено.',
  tooLateToCancel: 'Уже отправлено агенту — отменить нельзя.',
  agentGone: (a) => `⚠️ Сессия ${a} уже завершена.`,
  unknownCommand: (c) => `Не знаю команду ${c}. Список — /help.`,
  commandNeedsTopic: 'Эта команда работает внутри топика проекта.',
  help: [
    '**Orcagram** — твои агенты в Telegram.',
    '',
    '• **Реплай** на сообщение агента — ответ уйдёт именно ему.',
    '• **Сообщение** в топике проекта уйдёт единственному активному агенту, иначе спрошу, кому.',
    '• **/new и сообщение** — новая сессия с этим сообщением, даже если другие агенты уже работают.',
    '• Можно **голосом**, фото и файлами — агент получит текст и пути к файлам.',
    '',
    '/waiting — кто меня ждёт',
    '/status — агенты проекта · /all — все проекты',
    '/agents — агенты с кнопками экрана, последнего ответа и остановки',
    '/new — новая сессия · /stop — остановить · /resume — возобновить',
    '/screen — снимок терминала · /last — последний ответ',
    '/queue — очередь сообщений',
    '/mute 1h · /unmute — звук уведомлений',
    '/mirror on · /mirror off — все ответы агентов или только ответы тебе',
    '/sync — синхронизировать проекты и топики',
    '',
    'Слэш-команды агента: напиши `//compact`, и агент получит `/compact`.',
    '',
    'Реакции: 👀 принято · ✍ ждёт агента · 👍 доставлено · 👌 выполнено · 🙊 отменено · 🤷 не вышло',
  ].join('\n'),
  dashboardTitle: '🐋 **Orcagram**',
  dashboardCounts: (w, q, i) => `🟢 ${w} работают · 🟡 ${q} ждут ответа · ⚪ ${i} свободны`,
  dashboardUpdated: (t) => `_Обновлено ${t}_`,
  dashboardEmpty: '_Активных агентов нет._',
  refresh: '🔄 Обновить',
  whoIsWaiting: '🟡 Кто меня ждёт?',
  waitingTitle: '🟡 **Кто меня ждёт**',
  waitingEmpty: 'Никто не ждёт. 🎉',
  waitingQuestion: 'вопрос',
  waitingDialog: 'ждёт в терминале',
  statusTitle: (p) => `**${p}** — агенты`,
  allTitle: '**Все проекты**',
  noAgentsShort: '_нет активных агентов_',
  queueTitle: '**Очередь сообщений**',
  queueEmpty: 'Очередь пуста.',
  scopeAll: 'Все проекты',
  syncDone: (c, r, d) =>
    `🔄 Синхронизировано: создано топиков — ${c}, переименовано — ${r}, исчезло проектов — ${d}.`,
  screenTitle: (a) => `📺 ${a} — экран`,
  lastTitle: (a) => `💬 ${a} — последний ответ`,
  nothingYet: '_Пока ничего._',
  stopPrompt: (a) => `Остановить ${a}?`,
  interruptTurn: '⏸ Прервать ход',
  closeTerminal: '⏹ Закрыть терминал',
  interrupted: (a) => `⏸ ${a}: отправлено прерывание.`,
  closed: (a) => `⏹ Терминал ${a} закрыт.`,
  confirm: '✅ Подтвердить',
  chooseAgentFor: (a) => `Выбери агента — ${a}:`,
  newPrompt: 'Какого агента запустить?',
  bindPrompt: 'Привязать этот топик к проекту:',
  bound: (p) => `🔗 Топик привязан к проекту **${p}**.`,
  voiceRecognized: '🎙 **Распознано:**',
  voiceSend: '✅ Отправить',
  voiceEdit: '✏️ Исправить',
  voiceEditPrompt: 'Пришли исправленный текст ответом на это сообщение.',
  voiceUnavailable: 'Голосовые не настроены. Выполни `orcagram voice setup` на компьютере.',
  voiceFailed: (r) => `❌ Не удалось распознать голосовое: ${r}`,
  voiceTranscribing: '🎙 Распознаю…',
  fileTooLarge: (n, l) => `📎 ${n} больше ${l} МБ — пропущен.`,
  attachmentFailed: (n, r) => `📎 Не удалось скачать ${n}: ${r}. Сообщение уйдёт без него.`,
  attachmentMissing: (n, r) => `(Вложение "${n}" не дошло: ${r})`,
  attachmentTooLarge: (l) => `больше ${l} МБ`,
  attachedFiles: 'Приложенные файлы (сохранены на этом компьютере):',
  replyPrefix: (s) => `(Ответ из Telegram на: "${s}")`,
  voicePrefix: '(Голосовое из Telegram, расшифровка)',
  resumeList: 'Недавно завершённые сессии:',
  noEndedSessions: 'В этом проекте нет недавно завершённых сессий.',
  connectOk: (c) => `✅ Orcagram подключён к этому чату (\`${c}\`).`,
  hostUnavailable: '⚠️ Orca сейчас недоступна.',
  notSupported: 'Хост агентов это не поддерживает.',
  muteUsage: 'Формат: /mute 30m, /mute 2h или /mute 1d.',
  mirrorUsage:
    '/mirror on — в топике видны все ответы агентов; /mirror off — только ответы на твои сообщения.',
  answerClipped: '✂️ _Orca передала только начало ответа, целиком он в Orca._',
  bindNothing: 'У всех проектов уже есть топики. `/bind <имя проекта>` перенесёт проект сюда.',
  lastReply: '💬 Последний ответ',
  stopAgent: '⏹ Остановить',
}

const TABLE: Record<Locale, Strings> = { en, ru }

export function strings(locale: Locale): Strings {
  return TABLE[locale]
}
