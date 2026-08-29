import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertSubagentMaxDepth, settleRun } from '@deepseek-ai/dsh-subagent'

export const name = 'dsh-dynamic-subagent-model'
export const inject = ['tools', 'subagents', 'systemPrompt']

const DEFAULT_MAX_DEPTH = 3

function outputText(output) {
  return output
    .filter((value) => value && typeof value === 'object' && !Array.isArray(value) && value.type === 'text' && typeof value.text === 'string')
    .map((value) => value.text)
    .join('')
}

function stopReasonError(result) {
  switch (result.stopReason) {
    case 'completed': return undefined
    case 'aborted': return 'subagent run was cancelled'
    case 'error': return 'subagent run failed'
    case 'max-tokens': return 'subagent run hit its token limit before finishing'
    case 'refusal': return 'subagent declined the task'
    default: return `subagent run ended abnormally (${String(result.stopReason)})`
  }
}

function failureDetail(headline, result) {
  const diagnostic = result.diagnostic === undefined ? '' : `\nDiagnostic: ${result.diagnostic}`
  const partial = outputText(result.output)
  return `${headline}${diagnostic}${partial ? `\nPartial output before the run ended:\n${partial}` : ''}`
}

async function settleForeground(run) {
  const [execution] = await Promise.allSettled([
    run.result.then((result) => {
      const failure = stopReasonError(result)
      if (failure !== undefined) throw new Error(failureDetail(failure, result))
      return { kind: 'foreground', runId: run.id, output: result.output }
    }),
  ])
  const [disposal] = await Promise.allSettled([Promise.resolve().then(() => run.dispose())])
  if (execution.status === 'rejected') {
    if (disposal.status === 'rejected') {
      throw new AggregateError([execution.reason, disposal.reason], `subagent run failed: ${String(execution.reason)}; dispose failed: ${String(disposal.reason)}`)
    }
    throw execution.reason
  }
  if (disposal.status === 'rejected') throw disposal.reason
  return execution.value
}

async function settleBackground(start, signal) {
  try {
    return await settleRun(await start)
  } catch (error) {
    return signal.aborted && !(error instanceof AggregateError)
      ? { status: 'killed' }
      : { status: 'failed', detail: String(error) }
  }
}

function validateInvocation(args) {
  for (const [key, value] of [['description', args.description], ['prompt', args.prompt], ['provider', args.provider], ['model', args.model]]) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`${key} must be a non-empty string`)
    }
  }
  if (args.max_tokens !== undefined && (!Number.isSafeInteger(args.max_tokens) || args.max_tokens <= 0)) {
    throw new Error('max_tokens must be a positive safe integer when supplied')
  }
}

function buildRequest(args, parent, maxDepth) {
  validateInvocation(args)
  return {
    label: args.description,
    prompt: [{ type: 'text', text: args.prompt }],
    parent,
    agentOptions: {
      provider: args.provider,
      model: args.model,
      ...(args.max_tokens === undefined ? {} : { maxTokens: args.max_tokens }),
    },
    ...(maxDepth === undefined ? {} : { maxDepth }),
  }
}

function toolParameters(promptDescription, defaultBackground) {
  return {
    description: {
      type: 'string',
      required: true,
      description: 'A short (3-5 word) description of the delegated task, for display.',
    },
    prompt: {
      type: 'string',
      required: true,
      description: promptDescription,
    },
    provider: {
      type: 'string',
      required: true,
      description: 'Registered DSH LLM provider route used only by this new child agent (for example, res or shiel).',
    },
    model: {
      type: 'string',
      required: true,
      description: 'Model id used only by this new child agent. It is not inherited from the parent session.',
    },
    max_tokens: {
      type: 'number',
      description: 'Optional positive integer maximum output tokens for this child agent.',
    },
    run_in_background: {
      type: 'boolean',
      description: `Whether to run in the background. Defaults to ${defaultBackground}.`,
    },
  }
}

function toolOutput() {
  return {
    schema: {
      oneOf: [
        {
          type: 'object', additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'foreground' },
            runId: { type: 'string', required: true },
            output: { type: 'array', required: true, items: { type: 'json' } },
          },
        },
        {
          type: 'object', additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'background' },
            jobId: { type: 'string', required: true },
          },
        },
        {
          type: 'object', additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'continuable' },
            subagentId: { type: 'string', required: true },
          },
        },
      ],
    },
    render: (_args, value) => [{
      type: 'text',
      text: value.kind === 'background'
        ? `started background subagent job ${value.jobId}`
        : value.kind === 'continuable'
          ? `started subagent ${value.subagentId}`
          : outputText(value.output),
    }],
  }
}

function mountWhenProviderAvailable(ctx, providerName, mount) {
  let dispose
  const install = (provider) => {
    if (dispose !== undefined || ctx.subagents.getProvider(providerName) !== provider) return
    dispose = mount(provider)
  }
  // Subscribe before the first lookup so a provider transition cannot be lost
  // between observing the registry and installing lifecycle handlers.
  const add = ctx.on('subagent/provider-added', (provider) => {
    if (provider.name === providerName) install(provider)
  })
  const remove = ctx.on('subagent/provider-removed', (removed) => {
    if (removed !== providerName || dispose === undefined) return
    dispose()
    dispose = undefined
  })
  const current = ctx.subagents.getProvider(providerName)
  if (current !== undefined) install(current)
  return () => {
    add()
    remove()
    dispose?.()
  }
}

export function apply(ctx, config = {}) {
  const maxDepth = config.maxDepth === 'provider-managed' ? undefined : (config.maxDepth ?? DEFAULT_MAX_DEPTH)
  if (maxDepth !== undefined) assertSubagentMaxDepth(maxDepth)

  const spawnToolName = config.spawnToolName ?? 'subagent_model'
  const forkToolName = config.forkToolName ?? 'subagent_fork_model'
  if (spawnToolName === forkToolName) throw new Error('spawnToolName and forkToolName must be distinct')

  if (ctx.systemPrompt?.section) {
    ctx.systemPrompt.section({
      name: `tool:${spawnToolName}:model-selection`,
      order: 998,
      text: `Use ${spawnToolName} or ${forkToolName} when delegating work that needs a different child model. Every call must provide provider and model explicitly; provider is the LLM route (for example res or shiel), model is the model id, and max_tokens is optional. Choose ${spawnToolName} for a fresh self-contained child (background by default), and ${forkToolName} when the child should inherit completed parent turns (foreground by default). Model-specific upstream failures do not change the routing semantics.`
    })
  }

  ctx.effect(() => mountWhenProviderAvailable(ctx, 'spawn', (provider) => {
    if (provider.prepareContinuable === undefined) throw new Error('spawn provider does not support continuable subagents')
    return ctx.tools.register(defineTool({
      name: spawnToolName,
      description: 'Delegate a self-contained task to a new subagent with an explicitly selected LLM provider and model. This child starts with no parent conversation history. The selected provider and model apply only to the new child, so use it to route tasks by capability or avoid parent-model rate limits.',
      parameters: toolParameters('The complete, self-contained task for the child. It does not share this conversation history, so include all required context.', true),
      output: toolOutput(),
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) throw new Error('subagent_model requires a calling agent (exec.agent was undefined)')
        const request = buildRequest(args, parent, maxDepth)
        if (args.run_in_background !== false) {
          const started = await ctx.subagents.startContinuable({
            provider: 'spawn', label: args.description, request, signal: exec.signal,
          })
          return { kind: 'continuable', subagentId: started.childId }
        }
        return settleForeground(await ctx.subagents.start('spawn', { ...request, signal: exec.signal }))
      },
    }))
  }), 'dynamic-subagent-model: spawn tool')

  ctx.effect(() => mountWhenProviderAvailable(ctx, 'fork', () => ctx.tools.register(defineTool({
    name: forkToolName,
    description: 'Delegate a task to a one-shot subagent that inherits this conversation’s completed turns and uses an explicitly selected LLM provider and model. The selected provider and model apply only to the new child.',
    parameters: toolParameters('The task for the child. It already sees completed parent turns, so state only the additional work.', false),
    output: toolOutput(),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error('subagent_fork_model requires a calling agent (exec.agent was undefined)')
      const request = buildRequest(args, parent, maxDepth)
      if (args.run_in_background === true) {
        const jobs = ctx.get('jobs')
        if (jobs === undefined) throw new Error('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
        return {
          kind: 'background',
          jobId: jobs.start({
            kind: 'subagent',
            label: args.description,
            owner: parent,
            run: () => {
              const controller = new AbortController()
              return {
                cancel: (reason) => controller.abort(reason ?? 'background subagent task killed'),
                done: settleBackground(ctx.subagents.start('fork', { ...request, signal: controller.signal }), controller.signal),
              }
            },
          }),
        }
      }
      return settleForeground(await ctx.subagents.start('fork', { ...request, signal: exec.signal }))
    },
  }))), 'dynamic-subagent-model: fork tool')
}
