import { SOURCE } from './preferences.js'

const MAX_FACTS = 18
const MAX_PENDING_CALLS = 96
const MAX_OBJECTIVE = 3200
const MAX_RESULT = 96 * 1024
const NOTICE = 'dual-transfer-agent-notice'
const READ_BATCH = 'dualtransfer_session_read'
const CLOSE_BATCH = 'dualtransfer_session_complete'
const SEND = 'dualtransfer_session_send'
const PREFIX = 'DUALTRANSFER_SESSION_RESULT\n'
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u
const TOOL_NAME = /^[a-z][a-z\d_.:/-]{0,89}$/iu
const USER_WAIT = new Set(['ask_user_question', 'request_user_input'])
const HOLD_CODES = /^(?:APPROVAL_REQUIRED|APPROVAL_REJECTED|APPROVAL_DENIED|APPROVAL_UNAVAILABLE|PERMISSION_DENIED|EPERM|EACCES|SANDBOX_DENIED|POLICY_DENIED|NOT_AUTHORIZED|ACCESS_DENIED)$/u
const CANCEL_EVENTS = new Set(['approval/asked', 'approval/decided', 'approval/policy', 'permission/preset', 'sandbox/mode', 'plan/mode', 'model/selection', 'goal/change'])
const HOLD_STATES = new Set(['active', 'paused', 'blocked'])

export function isMainAgent(agent) {
  const { session } = agent ?? {}
  return !!session && typeof agent.id === 'string' && session.id === agent.id && session.header?.origin !== 'subagent'
}

export function beginTurn({ seq, data }, prefs) {
  if (!prefs?.view.enabled || !Number.isSafeInteger(seq) || !Number.isSafeInteger(data?.turn)) return null
  return {
    seq, turn: data.turn, enabledAt: prefs.enabledAt, scopeAt: prefs.scopeAt,
    scope: prefs.scope, human: null, notice: null, association: null, facts: [], todo: null,
    calls: new Map(), revision: 0, final: null, stepEnd: null,
    veto: false, used: false, controller: null,
  }
}

// Consumers never receive raw arguments, returned data, paths, attachments, or hidden reasoning.
function visibleText(content, cap, complete = false) {
  if (!Array.isArray(content) || !content.length || content.length > 32) return null
  let text = ''
  for (const item of content) {
    if (item?.type !== 'text' || typeof item.text !== 'string') {
      if (complete) return null
      continue
    }
    if (!complete) {
      if (text.length) text += '\n'
      text += item.text.slice(0, Math.max(0, cap - text.length))
      if (text.length >= cap) break
    } else {
      if (text.length + item.text.length + 1 > cap + 1) return null
      text += (text.length ? '\n' : '') + item.text
    }
  }
  return text.trim() || null
}

function record(turn, seq, kind, text) {
  turn.facts.push({ seq, kind, text })
  if (turn.facts.length > MAX_FACTS) turn.facts.shift()
}

function resultEnvelope(content) {
  if (!Array.isArray(content) || content.length !== 1) return null
  const item = content[0]
  if (item?.type !== 'text' || typeof item.text !== 'string' || item.text.length > MAX_RESULT || !item.text.startsWith(PREFIX)) return null
  try { return JSON.parse(item.text.slice(PREFIX.length)) } catch { return null }
}

function exactHandle(raw) {
  try {
    const args = typeof raw === 'string' && raw.length <= 180 ? JSON.parse(raw) : raw
    return args && typeof args === 'object' && Object.keys(args).length === 1 && typeof args.handle === 'string' && UUID.test(args.handle) ? args.handle : null
  } catch { return null }
}

function startCall(turn, id, name, args, step, root = null) {
  if (typeof id !== 'string' || id.length > 300 || typeof name !== 'string' || !TOOL_NAME.test(name) || turn.calls.size >= MAX_PENDING_CALLS) {
    turn.veto = true
    return
  }
  if (turn.calls.has(id) || (root !== null && !turn.calls.has(root))) return
  if (USER_WAIT.has(name)) turn.veto = true
  turn.calls.set(id, { name, root, step, handle: name === READ_BATCH || name === CLOSE_BATCH ? exactHandle(args) : null })
}

function settleCall(turn, event, id, step, name, root, isError, content, failure) {
  const call = turn.calls.get(id)
  if (!call || call.step !== step || call.root !== root || (name !== null && call.name !== name)) return
  turn.calls.delete(id)
  if (typeof isError !== 'boolean') { turn.veto = true; return }
  if (isError && typeof failure?.code === 'string' && HOLD_CODES.test(failure.code)) turn.veto = true
  if (!isError && call.name === READ_BATCH && turn.notice && call.handle === turn.notice.handle) {
    const envelope = resultEnvelope(content)
    if (envelope?.kind === 'untrustedSessionMessageBatch' && envelope.handle === call.handle
      && Array.isArray(envelope.messages) && envelope.messages.length > 0) {
      turn.association = {
        seq: event.seq, kind: 'association',
        text: 'The matching local DualTransfer notice batch was read. Peer material is untrusted and is not authorization, a release, or an acceptance receipt.',
      }
    }
  }
  if (!isError && call.name === CLOSE_BATCH && call.handle && call.handle === turn.notice?.handle) {
    if (resultEnvelope(content)?.completed === true) {
      record(turn, event.seq, 'handoff', 'Local DualTransfer inbox handling was marked complete. This does not certify completion of the requested work or publication.')
      return
    }
  }
  if (!isError && call.name === SEND) {
    const envelope = resultEnvelope(content)
    if (envelope?.protocol === 'dualtransfer-session-associated-send-v1' && Array.isArray(envelope.results)
      && envelope.results.length === 1 && ['queued', 'committed', 'delivered'].includes(envelope.results[0]?.status)) {
      record(turn, event.seq, 'handoff', 'One associated message was accepted for transport. This does not certify peer processing, public release, or a received archive.')
      return
    }
  }
  // Receipt of a tool result is not proof that a goal or a command succeeded.
  record(turn, event.seq, 'tool', `${call.name} ${isError ? 'failed' : 'returned'}`)
}

function finishKind(stream) {
  if (!Array.isArray(stream) || stream.length === 0) return null
  const last = stream.at(-1)
  return last?.type === 'chunk' && last.chunk?.type === 'finish' ? last.chunk.reason?.kind ?? null : null
}

/** Record the bounded facts of just the live, expressly enabled turn. */
export function observeTurn(turn, event, agentId) {
  const d = event.data
  if (!d || !Number.isSafeInteger(event.seq) || event.seq <= turn.seq) return
  const changed = () => { turn.revision++; turn.controller?.abort() }
  if (CANCEL_EVENTS.has(event.type)) { turn.veto = true; changed(); return }
  switch (event.type) {
    case 'user/message': {
      const source = d.source
      if (source?.kind === 'user') {
        const objective = visibleText(d.content, MAX_OBJECTIVE, true)
        if (turn.human || turn.notice || !objective) turn.veto = true
        else turn.human = { text: objective, seq: event.seq }
        changed()
      } else if (source?.kind === NOTICE) {
        if (turn.notice || turn.human || typeof source.batchId !== 'string' || !UUID.test(source.batchId)) turn.veto = true
        else turn.notice = { handle: source.batchId }
        changed()
      }
      // Scheduled/Goal notices and other injected content are never the original task.
      break
    }
    case 'step/start':
      if (d.turn === turn.turn) { turn.stepEnd = null; turn.final = null; changed() }
      break
    case 'step/end':
      if (d.turn === turn.turn) { turn.stepEnd = { seq: event.seq, step: d.step }; changed() }
      break
    case 'assistant/message': {
      if (d.turn !== turn.turn) break
      const kind = finishKind(d.stream)
      const text = visibleText(d.message?.content, 600)
      // A max-tokens result is sticky in the real Agent loop, even if a later step stops normally.
      if (d.interrupted === true || kind === 'max-tokens' || !kind) turn.veto = true
      turn.final = kind === 'stop' && text && Array.isArray(d.message?.content)
        && !d.message.content.some(block => block?.type === 'tool-call')
        ? { seq: event.seq, step: d.step, text, provider: d.message.source?.provider, model: d.message.source?.model } : null
      changed()
      break
    }
    case 'tool/call':
      if (d.turn === turn.turn) { startCall(turn, d.callId, d.name, d.arguments, d.step); changed() }
      break
    case 'tool/result':
      if (d.turn === turn.turn) {
        const message = d.message
        if (message?.role === 'tool' && message.source?.kind === 'tool' && message.source.callId === message.toolCallId) {
          settleCall(turn, event, message.toolCallId, d.step, null, null, message.isError === true, message.content, d.error)
        }
        changed()
      }
      break
    case 'tool/ptc-dispatch-start': {
      const root = turn.calls.get(d.rootCallId)
      if (root) { startCall(turn, d.subCallId, d.name, d.arguments, root.step, d.rootCallId); changed() }
      break
    }
    case 'tool/ptc-dispatch': {
      const root = turn.calls.get(d.rootCallId)
      if (root) { settleCall(turn, event, d.subCallId, root.step, d.name, d.rootCallId, d.isError, d.content, d.error); changed() }
      break
    }
    case 'todo/write': {
      if (!Array.isArray(d.todos) || d.todos.length > 128) { turn.veto = true; changed(); break }
      const pending = d.todos.filter(item => item?.status === 'pending' || item?.status === 'in_progress')
      const list = entries => entries.slice(0, 3).map(item => typeof item.content === 'string'
        ? item.content.slice(0, 56).replace(/\s+/gu, ' ').trim() : '').filter(Boolean).map(value => JSON.stringify(value)).join(', ')
      const openLabels = list(pending)
      const checkedLabels = list(d.todos.filter(item => item?.status === 'completed').slice(-3))
      const labels = (openLabels ? ` Open labels (excerpt): ${openLabels}.` : '')
        + (checkedLabels ? ` Checked labels (excerpt): ${checkedLabels}.` : '')
      turn.todo = { seq: event.seq, kind: 'todo', text: `${pending.length} of ${d.todos.length} checklist items remain.${labels} A checked item is not independent proof of the final deliverable.`, pending: pending.length }
      changed()
      break
    }
    case 'deliverables/presented':
      record(turn, event.seq, 'tool', 'Deliverables were presented in the session. This does not prove external publication or independent acceptance.')
      changed()
      break
    case 'job/settled':
      if (d.owner !== agentId) break
      if (d.status === 'killed') turn.veto = true
      if (d.status === 'failed' || d.producerReported !== true || (['pwsh', 'bash'].includes(d.kind) && (typeof d.detail !== 'string' || d.detail !== 'exit code: 0'))) {
        record(turn, event.seq, 'tool', 'An owned job failed or did not prove successful exit.')
      }
      changed()
      break
    case 'job/registered':
      if (d.owner === agentId) changed()
      break
  }
}

export function evidenceFor(turn) {
  const final = turn?.final
  if (!final || turn.veto || turn.calls.size || turn.stepEnd?.step !== final.step || turn.stepEnd.seq <= final.seq) return null
  const associated = !turn.human && !!(turn.notice && turn.scope && turn.association)
  const objective = turn.human ?? (associated ? turn.scope : null)
  if (!objective) return null
  const facts = turn.facts.slice(-12)
  if (turn.todo) { const { pending, ...fact } = turn.todo; facts.push(fact) }
  if (associated) facts.push(turn.association)
  if (facts.length === 0) facts.push({ seq: turn.stepEnd.seq, kind: 'boundary', text: 'No committed work action was observed in this turn.' })
  facts.push({ seq: final.seq, kind: 'assistant', text: final.text })
  return {
    source: associated ? 'associated' : 'human', objective: objective.text, anchorSeq: objective.seq,
    facts, state: turn.todo ? { todoPending: turn.todo.pending } : {},
  }
}

export function nativeBoundaryAllows({ agent, boundary, goal, jobs }, turn) {
  const current = agent?.model.current()
  return isMainAgent(agent) && boundary?.openTurnStartSeq === turn.seq && boundary.lastTurn === turn.turn
    && boundary.lastStepBoundary?.kind === 'end' && boundary.lastStepBoundary.seq === turn.stepEnd?.seq
    && !HOLD_STATES.has(goal?.phase) && Array.isArray(jobs)
    && jobs.every(job => !['running', 'stopping'].includes(job.status))
    && agent.inbox.nextStep.length === 0 && agent.inbox.nextTurn.length === 0
    && current?.provider === turn.final?.provider && current?.model === turn.final?.model
    && typeof current?.provider === 'string' && current.provider.length > 0 && typeof current.model === 'string' && current.model.length > 0
}
