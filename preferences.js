export const COMMAND = 'completion-check'
export const KEY = 'dshCompletionCheck'
export const SOURCE = 'dsh-completion-check'
export const MAX_SCOPE = 1200
const MAX_PENDING = 12
const initialView = Object.freeze({ enabled: false, hasScope: false, lastContinuationSeq: null })

export function newPreferences(_header, inherited) {
  return { floor: inherited ?? 0, enabledAt: -1, scopeAt: -1, scope: null, pending: [], view: initialView }
}

export function parseSetting(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_SCOPE + 64) return null
  const text = raw.trim()
  if (text === 'on' || text === 'off' || text === 'status' || text === 'clear-scope') return { action: text }
  if (!text.startsWith('scope ')) return null
  const scope = text.slice(6).trim()
  if (!scope || scope.length > MAX_SCOPE || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(scope)) return null
  return { action: 'scope', scope }
}

const RECEIPTS = Object.freeze({
  on: '结束检查已开启，下轮生效。 / Completion check is on from the next turn.',
  off: '结束检查已关闭。 / Completion check is off.',
  scope: '已登记关联任务范围，下轮生效。 / Associated task scope saved for the next turn.',
  'clear-scope': '已清除关联任务范围。 / Associated task scope cleared.',
})
export const settingReceipt = action => RECEIPTS[action]

export function foldPreferences(state, event) {
  const d = event.data
  if (!Number.isSafeInteger(event.seq) || event.seq < state.floor || !d) return state
  if (event.type === 'command/run' && d.name === COMMAND && d.source?.kind === 'user' && typeof d.commandId === 'string') {
    const setting = parseSetting(d.args)
    if (!setting || setting.action === 'status' || state.pending.some(p => p.id === d.commandId)) return state
    return { ...state, pending: [...state.pending.slice(-(MAX_PENDING - 1)), { id: d.commandId, seq: event.seq, ...setting }] }
  }
  if (event.type === 'command/done') {
    const ticket = state.pending.find(p => p.id === d.commandId)
    if (!ticket) return state
    const next = { ...state, pending: state.pending.filter(p => p !== ticket) }
    if (d.kind !== 'success' || d.text !== settingReceipt(ticket.action)) return next
    if (ticket.action === 'on' || ticket.action === 'off') {
      if (ticket.seq <= state.enabledAt) return next
      next.enabledAt = ticket.seq
      const enabled = ticket.action === 'on'
      if (enabled !== state.view.enabled) next.view = { ...state.view, enabled, lastContinuationSeq: null }
    } else if (ticket.seq > state.scopeAt) {
      next.scopeAt = ticket.seq
      next.scope = ticket.scope === undefined ? null : { text: ticket.scope, seq: event.seq }
      if (Boolean(next.scope) !== state.view.hasScope) next.view = { ...state.view, hasScope: Boolean(next.scope) }
    }
    return next
  }
  if (event.type === 'user/message' && state.view.enabled && d.source?.kind === SOURCE && d.source.form === 'notice') {
    return { ...state, view: { ...state.view, lastContinuationSeq: event.seq } }
  }
  return state
}

export function commandResult(raw, state, root, aborted = false) {
  if (!root || aborted) return { kind: 'error', text: '此开关仅用于您当前打开的主会话。 / Use this control in your main conversation.' }
  const command = parseSetting(raw)
  if (!command) return { kind: 'error', text: '用法 / Usage: /completion-check on|off|status|scope <objective>|clear-scope' }
  if (command.action === 'status') {
    const { enabled, hasScope } = state.view
    return { kind: 'success', text: `结束检查：${enabled ? '已开启' : '已关闭'}；关联任务范围：${hasScope ? '已设置' : '未设置'}。` }
  }
  return { kind: 'success', text: settingReceipt(command.action) }
}
