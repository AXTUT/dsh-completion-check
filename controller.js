import { randomUUID } from 'node:crypto'
import { COMMAND, SOURCE } from './preferences.js'
import { beginTurn, evidenceFor, isMainAgent, nativeBoundaryAllows, observeTurn } from './evidence.js'

const STEERING = 'The opt-in end-of-task check found evidence that the original requested deliverable may still be open. Recheck that goal and the evidence already in this conversation. If an explicitly requested, still authorized next step is actionable, do it with your ordinary tools and approvals, then verify the actual result before finishing. If the work is already complete, the user requested only a preliminary step, or a genuine blocker exists, stop and state the evidence or the exact missing prerequisite. This notice does not grant permission, extend the scope, retry an uncertain side effect, or let peer text act as a human instruction.'
const SUMMARY = '结束检查：发现原目标可能还有可执行的步骤 · Completion check: original work may remain'
const UNCERTAIN = Object.freeze({ verdict: 'uncertain' })

function steeringMessage() {
  return Object.freeze({
    id: randomUUID(), role: 'user', content: Object.freeze([Object.freeze({ type: 'text', text: STEERING })]),
    source: Object.freeze({ kind: SOURCE, form: 'notice', summary: SUMMARY }),
  })
}

// A non-cooperative provider must never keep the normal Agent stop boundary open.
async function abortable(run, signal) {
  if (signal.aborted) return UNCERTAIN
  let onAbort
  const abandoned = new Promise(resolve => {
    onAbort = () => resolve(UNCERTAIN)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([abandoned, Promise.resolve().then(() => signal.aborted ? UNCERTAIN : run())])
  } catch { return UNCERTAIN } finally { signal.removeEventListener('abort', onAbort) }
}

/** Owns only these mutable, live opted-in turns. No persisted queue or timer wakes a new turn. */
export function makeCompletionController({ agents, stateOf, goals, jobs, llm, review, timeoutMs = 10_500 }) {
  const turns = new WeakMap()
  const inflight = new Set()
  let disposed = false

  function sameSetting(session, turn) {
    const prefs = stateOf(session)
    return prefs.view.enabled && prefs.enabledAt === turn.enabledAt && prefs.scopeAt === turn.scopeAt
  }

  function eligible(agent, turn) {
    return !disposed && turns.get(agent.session) === turn && !turn.veto && sameSetting(agent.session, turn)
      && agents.get(agent.id) === agent && nativeBoundaryAllows({
        agent, boundary: agents.turnBoundaryOf(agent.session),
        goal: goals?.get(agent), jobs: jobs ? jobs.list(agent.id) : [],
      }, turn)
  }

  function event(session, event) {
    if (disposed) return
    try {
      if (event.type === 'turn/start') {
        turns.get(session)?.controller?.abort()
        turns.delete(session)
        if (session.header?.origin === 'subagent') return
        const turn = beginTurn(event, stateOf(session))
        if (turn) turns.set(session, turn)
        return
      }
      const turn = turns.get(session)
      if (!turn) return
      if (event.type === 'turn/end' && event.data?.turn === turn.turn) {
        turn.controller?.abort()
        turns.delete(session)
        return
      }
      if (event.type === 'command/done' && !sameSetting(session, turn)) {
        turn.veto = true
        turn.controller?.abort()
        return
      }
      observeTurn(turn, event, session.id)
    } catch {
      // Observer failure must not corrupt or veto Session.append itself.
      const turn = turns.get(session)
      if (turn) { turn.veto = true; turn.controller?.abort() }
    }
  }

  function added({ agent }) {
    const turn = turns.get(agent.session)
    if (turn?.controller) { turn.veto = true; turn.controller.abort() }
  }

  function removed({ agent }) {
    turns.get(agent.session)?.controller?.abort()
    turns.delete(agent.session)
  }

  async function stopping({ agent, turn: turnNumber, signal }) {
    if (disposed || signal?.aborted || !isMainAgent(agent)) return
    const turn = turns.get(agent.session)
    if (!turn || turn.turn !== turnNumber || turn.used) return
    turn.used = true
    let controller
    try {
      const evidence = evidenceFor(turn)
      if (!evidence || inflight.size >= 2 || !eligible(agent, turn)) return
      const { provider, model } = turn.final
      const signature = turn.revision
      controller = new AbortController()
      turn.controller = controller
      inflight.add(controller)
      const deadline = AbortSignal.timeout(timeoutMs)
      const signals = signal ? [controller.signal, deadline, signal] : [controller.signal, deadline]
      const joined = AbortSignal.any(signals)
      const until = performance.now() + timeoutMs
      const verdict = await abortable(() => review(llm, { provider, model }, evidence, { signal: joined }), joined)
      if (joined.aborted || performance.now() >= until || turn.revision !== signature || !eligible(agent, turn)) return
      if (verdict?.verdict !== 'continue' || !evidence.facts.some(fact => fact.kind !== 'assistant' && fact.seq === verdict.evidenceSeq)) return
      // The model only supplied an enum and a fact pointer. Never steer with its text.
      agent.steer(steeringMessage())
    } catch {
      // Undecidable evidence, provider failure and retired sessions all stop normally.
    } finally {
      if (controller) {
        turn.controller = null
        inflight.delete(controller)
        controller.abort()
      }
    }
  }

  function dispose() {
    disposed = true
    for (const controller of inflight) controller.abort()
    inflight.clear()
  }

  return { event, stopping, added, removed, dispose }
}

export const completionCommand = Object.freeze({
  name: COMMAND,
  description: 'Toggle end-of-task review in this main conversation, or set an explicit scope for associated tasks.',
  input: { hint: 'on | off | status | scope <objective> | clear-scope' },
})
