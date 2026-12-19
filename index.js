import { z } from 'zod'
import { KEY, newPreferences, foldPreferences, commandResult } from './preferences.js'
import { makeCompletionController, completionCommand } from './controller.js'
import { isMainAgent } from './evidence.js'
import { reviewCompletion } from './audit.js'

export const inject = ['agents', 'commands', 'llm', 'sessionProjections']

const seq = z.number().int().nonnegative()
const stamp = z.number().int().min(-1)
const viewSchema = z.object({ enabled: z.boolean(), hasScope: z.boolean(), lastContinuationSeq: seq.nullable() })
const stateSchema = z.object({
  floor: seq, enabledAt: stamp, scopeAt: stamp,
  scope: z.object({ text: z.string().min(1).max(1200), seq }).nullable(),
  pending: z.array(z.object({
    id: z.string(), seq, action: z.enum(['on', 'off', 'clear-scope', 'scope']), scope: z.string().max(1200).optional(),
  })).max(12),
  view: viewSchema,
})

export async function apply(ctx) {
  const handle = await ctx.sessionProjections.register({
    key: KEY, stateVersion: 1, stateSchema, init: newPreferences, apply: foldPreferences,
    wire: { viewSchema, view: state => state.view, summary: false },
  })
  const stateOf = session => handle.stateOf(session)
  const controller = makeCompletionController({
    agents: ctx.agents, stateOf, llm: ctx.llm, review: reviewCompletion,
    goals: { get: agent => ctx.get('goals')?.get(agent) },
    jobs: { list: id => ctx.get('jobs')?.list(id) ?? [] },
  })
  ctx.effect(() => () => controller.dispose(), 'completion-check live controller')
  ctx.commands.register({
    ...completionCommand,
    handler({ agent, rawInput, signal }) {
      const root = isMainAgent(agent) && ctx.agents.get(agent.id) === agent
      if (!root || signal.aborted) return commandResult(rawInput, null, root, signal.aborted)
      try { return commandResult(rawInput, stateOf(agent.session), root) } catch {
        return { kind: 'error', text: '会话设置尚未就绪，请稍后重试。 / The conversation setting is not ready yet.' }
      }
    },
  })
  ctx.on('session/event', controller.event)
  ctx.on('agent/inbox/inserted', controller.added)
  ctx.on('agent/disposed', controller.removed)
  ctx.on('agent/turn-stopping', controller.stopping)
}
