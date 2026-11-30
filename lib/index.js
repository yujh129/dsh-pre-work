/**
 * dsh-pre-work — pre-step task shaping for DeepSeek Harness agents.
 *
 * Module A: intercepts the first step of each user turn, classifies the
 * request, and (only for genuinely new tasks) either passes through, polishes
 * the request into an explicit goal→constraints→completion-criteria shape, or
 * runs a short clarification loop first.
 *
 * Module B: `/pre-work-model` command + `preWorkModelConfig` service for routing
 * the two helper subagents (polish / clarify) to a different model, session-
 * scoped with an optional global default.
 *
 * Zero runtime imports from host packages — every service is duck-typed off
 * `ctx` so the plugin degrades loudly-but-safely on any composition.
 * @module dsh-pre-work
 */

import z from '@deepseek-ai/schemastery'

export const name = 'dsh-pre-work'

/** Config schema (rendered in the plugin settings area). */
export const Config = z.object({
  mode: z
    .const(['first-only', 'every-message'])
    .default('first-only')
    .description('first-only: shape only the first step of each user turn (recommended). every-message: attempt shaping on every step — debugging only, not recommended.'),
  polish: z
    .object({
      provider: z.string().description('LLM provider id for the polish subagent. Empty = inherit the main agent route.'),
      model: z.string().description('Model id for the polish subagent. Empty = inherit.'),
      reasoningEffort: z.string().description('Reasoning effort id. Empty = inherit / provider default.'),
    })
    .description('Global default route for the polish subagent. Leave provider empty to inherit the main agent route (recommended).'),
  clarify: z
    .object({
      provider: z.string().description('LLM provider id for the clarify subagent. Empty = inherit the main agent route.'),
      model: z.string().description('Model id for the clarify subagent. Empty = inherit.'),
      reasoningEffort: z.string().description('Reasoning effort id. Empty = inherit / provider default.'),
    })
    .description('Global default route for the clarify subagent. Leave provider empty to inherit the main agent route (recommended).'),
})

/** Services this plugin prefers but does not require. */
const OPTIONAL_SERVICES = ['subagents', 'userQuestions', 'commands', 'configEditor', 'llm']

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

/** Pull model-facing text out of content blocks; non-text blocks are preserved separately by the caller. */
function blockText(block) {
  if (block && block.type === 'text' && typeof block.text === 'string') return block.text
  return ''
}

/** Extract the combined user text of a turn's incoming messages. */
function extractText(messages) {
  const parts = []
  for (const message of messages ?? []) {
    for (const block of message?.content ?? []) {
      const text = blockText(block)
      if (text) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

/** Collect every non-text block so a rewrite never drops attachments. */
function extractNonTextBlocks(messages) {
  const blocks = []
  for (const message of messages ?? []) {
    for (const block of message?.content ?? []) {
      if (block?.type !== 'text') blocks.push(block)
    }
  }
  return blocks
}

/** Build a fresh frozen UserMessage the same way the host's createMessage does. */
function randomId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* fall through */ }
  return `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, ch => {
    const rand = Math.trunc(Math.random() * 16)
    const value = ch === 'x' ? rand : (rand & 0x3) | 0x8
    return value.toString(16)
  })
}

function buildUserMessage(blocks) {
  const frozen = structuredClone({ id: randomId(), role: 'user', content: blocks, source: { kind: 'user' } })
  return Object.freeze(frozen)
}

/** Replace the text of an enter decision while preserving attachments and the downstream decision. */
function withRewrittenText(decision, text) {
  const blocks = [{ type: 'text', text }, ...extractNonTextBlocks(decision.messages)]
  return { ...decision, messages: [buildUserMessage(blocks)] }
}

/* ------------------------------------------------------------------ */
/* Local classification heuristics (zero-cost gate before any LLM)     */
/* ------------------------------------------------------------------ */

const ACK_RE = /^(好的?|嗯+|对+|是[的哈]?|行+|ok|okay|yes|sure|go( on)?|continue|接着?(做|来|干)?|继续|可以|就这么办|收到|明白)[,，。!.!~\s]/i
const CONTINUE_RE = /(继续|接着|go on|keep going|continue|接着做)/i
const CORRECTION_RE = /(不对|不对吧|错了|说错了|搞错了|不是这样|不是这个意思|我说的不是|别这?样|不要这?样|重新|重来|应该是|改成|换[成个]|wrong|not (that|quite|exactly)|actually|instead|i meant|my mistake|scratch that)/i
const SUPPLEMENT_RE = /^(另外|补充(一下)?|还有|再加|对了|此外|顺便|also|additionally|one more|by the way|btw)([,，：:.!]|\s|[\u4e00-\u9fa5])/i
// Markers of a task book that already states goal / constraints / completion criteria.
const STRUCTURED_RE = /(^|\n)\s*[-#*]*\s*(目标|任务目标|要求|约束|限制|限制条件|完成标准|验收标准|验收条件|deliverables?|acceptance criteria|constraints?|goal)s?\s*[:：]/i
const QUESTION_ONLY_RE = /^[^.!?\n]{0,60}[?？]\s*$/

/** Whether the text reads like an answer to a previous question rather than a new task (A2/A8). */
export function looksLikeFollowUp(text) {
  if (!text) return true
  if (ACK_RE.test(text) || CORRECTION_RE.test(text) || SUPPLEMENT_RE.test(text)) return true
  // A short reply that only says "continue".
  if (CONTINUE_RE.test(text) && text.length <= 24) return true
  // Very short acknowledgements without any task content.
  if (text.length <= 10 && !/[\u4e00-\u9fa5a-zA-Z]{4,}/.test(text.replace(ACK_RE, ''))) return true
  return false
}

/** Whether the text already reads as a structured task book (A3 fast lane). */
export function looksStructured(text) {
  if (STRUCTURED_RE.test(text)) return true
  // Long, imperative, multi-sentence requests are treated as structured enough.
  const sentences = text.split(/[.!?\n。！？]/).filter(part => part.trim().length > 0)
  return text.length >= 120 && sentences.length >= 3
}

/* ------------------------------------------------------------------ */
/* Session authorization policy (B5)                                   */
/* ------------------------------------------------------------------ */

/**
 * Read the exact routes authorized for a session by scanning its durable log
 * for the `subagent/model-selection-policy` event. The host appends it before
 * the first model request, so a bounded scan from seq 0 is enough.
 * @returns AllowedModelRoute[] when a policy exists, otherwise undefined
 *   (meaning: restrict explicit selection to the parent route).
 */
export function findSessionPolicy(session) {
  if (!session || typeof session.eventAt !== 'function') return null
  const firstLiveSeq = typeof session.firstLiveSeq === 'number' ? session.firstLiveSeq : 0
  const limit = Math.min(firstLiveSeq, 400)
  for (let seq = 0; seq <= limit; seq++) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      return null
    }
    if (!event) continue
    if (event.type === 'subagent/model-selection-policy') {
      const routes = event.data?.allowedModels
      return Array.isArray(routes) && routes.length > 0 ? routes.map(route => ({ ...route })) : null
    }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* Model catalog + route validation (B5)                               */
/* ------------------------------------------------------------------ */

class CatalogCache {
  constructor() {
    this.providers = null
    this.models = new Map()
    this.providerAt = 0
    this.modelAt = new Map()
  }
}

const CATALOG_TTL_MS = 60_000

async function listProvidersCached(llm, cache, signal) {
  if (cache.providers && Date.now() - cache.providerAt < CATALOG_TTL_MS) return cache.providers
  const providers = await llm.listProviders()
  cache.providers = providers
  cache.providerAt = Date.now()
  return providers
}

async function listModelsCached(llm, cache, provider, signal) {
  const at = cache.modelAt.get(provider) ?? 0
  const known = cache.models.get(provider)
  if (known && Date.now() - at < CATALOG_TTL_MS) return known
  const models = await llm.listModels(provider)
  cache.models.set(provider, models)
  cache.modelAt.set(provider, Date.now())
  return models
}

/**
 * Validate a configured route against (1) the session authorization policy,
 * (2) the live LLM catalog, and (3) the model's real effort list.
 * @returns {Promise<{ route?: {provider: string; model: string; reasoningEffort?: string}, note: string }>}
 *   route is undefined (with a note) whenever the saved config must fall back to inheritance.
 */
export async function resolveConfiguredRoute(ctx, agent, role, configured, signal) {
  const inherit = { route: undefined, note: 'inherit' }
  if (!configured || !configured.provider || !configured.model) return inherit
  const llm = ctx.get('llm')
  if (!llm || typeof llm.listProviders !== 'function') {
    return { route: undefined, note: `saved ${role} route unavailable: llm service missing` }
  }
  const route = { provider: String(configured.provider), model: String(configured.model) }
  if (configured.reasoningEffort) route.reasoningEffort = String(configured.reasoningEffort)

  // 1. Session authorization.
  const policy = findSessionPolicy(agent.session)
  if (policy) {
    const allowed = policy.some(item => item.provider === route.provider && item.model === route.model)
    if (!allowed) {
      return { route: undefined, note: `saved ${role} route ${route.provider}/${route.model} is not authorized in this session` }
    }
  } else {
    // No policy event → only the parent's own route may be selected explicitly.
    const parent = agent.options ?? {}
    if (route.provider !== parent.provider || route.model !== parent.model) {
      return { route: undefined, note: `saved ${role} route ${route.provider}/${route.model} is not authorized in this session` }
    }
  }

  // 2. Live catalog.
  try {
    const cache = catalogCacheFor(agent)
    const providers = await listProvidersCached(llm, cache, signal)
    if (!providers.some(item => item.id === route.provider)) {
      return { route: undefined, note: `saved ${role} route ${route.provider}/${route.model} is no longer in the provider catalog` }
    }
    const models = await listModelsCached(llm, cache, route.provider, signal)
    if (!models.some(item => item.id === route.model)) {
      return { route: undefined, note: `saved ${role} route ${route.provider}/${route.model} is no longer in the model catalog` }
    }
  } catch (error) {
    // A transient catalog failure must not block delegation: inherit instead.
    return { route: undefined, note: `saved ${role} route could not be validated (${String(error?.message ?? error)})` }
  }

  // 3. Reasoning effort must be one of the model's real efforts (reject-style).
  //    A model that advertises no efforts must never receive an explicit one —
  //    dsh-llm rejects such calls before provider I/O, so we drop the effort.
  if (route.reasoningEffort && typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, signal)
      const efforts = info?.reasoning?.efforts ?? []
      if (efforts.length > 0 && !efforts.some(item => item.id === route.reasoningEffort)) {
        return { route: undefined, note: `saved ${role} effort "${route.reasoningEffort}" is not offered by ${route.provider}/${route.model}` }
      }
      if (efforts.length === 0) {
        delete route.reasoningEffort
      }
    } catch (error) {
      if (error?.code === 'INVALID_MODEL_REASONING') {
        // The model does not support reasoning at all — keep the route, drop the effort.
        delete route.reasoningEffort
      } else {
        return { route: undefined, note: `saved ${role} route could not be validated (${String(error?.message ?? error)})` }
      }
    }
  }
  return { route, note: 'explicit' }
}

/** Per-agent catalog cache slot (kept in a WeakMap, GC'd with the agent — the agent object may be frozen). */
const catalogCaches = new WeakMap()

function catalogCacheFor(agent) {
  let cache = catalogCaches.get(agent)
  if (cache === undefined) {
    cache = new CatalogCache()
    catalogCaches.set(agent, cache)
  }
  return cache
}

/* ------------------------------------------------------------------ */
/* Subagent runners (A5/A6: fail loud, then pass through)              */
/* ------------------------------------------------------------------ */

const SPAWN_PROVIDER = 'spawn'

function joinOutputText(result) {
  const parts = []
  for (const block of result?.output ?? []) {
    const text = blockText(block)
    if (text) parts.push(text)
  }
  return parts.join('\n').trim()
}

/**
 * Run one helper subagent through `ctx.subagents`.
 * @returns {Promise<{ ok: boolean, text?: string, structured?: unknown, note?: string }>}
 */
async function runHelperSubagent(ctx, agent, options) {
  const { label, promptText, route, outputSchema, signal } = options
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return { ok: false, note: 'subagents service is unavailable' }
  }
  const spec = {
    provider: SPAWN_PROVIDER,
    label,
    delivery: 'caller',
    parent: agent,
    signal,
    prompt: [{ type: 'text', text: promptText }],
  }
  if (route) spec.agentOptions = { ...route }
  if (outputSchema) spec.outputSchema = outputSchema
  let activation
  try {
    activation = await subagents.startActivation(spec)
  } catch (error) {
    return { ok: false, note: `subagent "${label}" could not start: ${String(error?.message ?? error)}` }
  }
  let result
  try {
    result = await activation.result
  } finally {
    try { await activation.dispose?.() } catch { /* teardown best-effort */ }
  }
  if (!result || result.stopReason !== 'completed') {
    return { ok: false, note: `subagent "${label}" stopped (${result?.stopReason ?? 'no result'})` }
  }
  return { ok: true, text: joinOutputText(result), structured: result.structured }
}

/* ------------------------------------------------------------------ */
/* Prompts                                                             */
/* ------------------------------------------------------------------ */

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    isNewTask: { type: 'boolean' },
    isClear: { type: 'boolean' },
  },
  required: ['isNewTask', 'isClear'],
  additionalProperties: false,
}

const CLARIFY_SCHEMA = {
  type: 'object',
  properties: {
    understanding: { type: 'string' },
    questions: {
      type: 'array',
      minItems: 2,
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 3 },
        },
        required: ['question', 'options'],
        additionalProperties: false,
      },
    },
  },
  required: ['understanding', 'questions'],
  additionalProperties: false,
}

function judgePrompt(text) {
  return [
    'You are a task-intent classifier inside a coding agent. Analyze the user message below and answer with JSON.',
    '',
    'Decide:',
    '- isNewTask: true only if the message starts a NEW engineering task. Replies to earlier questions ("yes", "ok", "continue", corrections like "no, do X instead", parameter supplements) are NOT new tasks.',
    '- isClear: true only if the message, as a task, already states (1) a concrete goal, (2) meaningful constraints or scope, and (3) some verifiable completion criteria — even if informally worded. Vague one-liners, bare feature wishes without scope, or questions are NOT clear.',
    '',
    'Respond with JSON only: {"isNewTask": boolean, "isClear": boolean}.',
    '',
    '--- USER MESSAGE START ---',
    text,
    '--- USER MESSAGE END ---',
  ].join('\n')
}

function polishPrompt(text) {
  return [
    'You are a request polisher inside a coding agent. Rewrite the user message into a sharper task brief. You MUST NOT answer the task, propose solutions, or add requirements the user did not state.',
    '',
    'Output rules:',
    '- Respond with the rewritten brief ONLY — no preamble, no quotes, no commentary.',
    '- Keep the user\'s language (Chinese → Chinese, English → English).',
    '- Chinese output: 200–350 characters. English output: 300–450 characters.',
    '- Structure the brief as: goal, then constraints/scope, then completion criteria. Use short labelled sections.',
    '- Preserve every concrete detail the user gave. Do not invent facts.',
    '',
    '--- USER MESSAGE START ---',
    text,
    '--- USER MESSAGE END ---',
  ].join('\n')
}

function clarifyPrompt(text) {
  return [
    'You are a clarification coach inside a coding agent. The user message below looks like a task but is ambiguous.',
    '',
    'Respond with JSON only, shaped as:',
    '{"understanding": "<2-3 sentence restatement of what you understand the user wants>", "questions": [{"question": "...", "options": ["...", "..."]}, ...]}',
    '',
    'Rules:',
    '- 2 to 3 questions maximum. Each question targets ONE missing dimension (scope, target artifact, tech constraints, definition of done, ...).',
    '- Each question offers 2-3 concrete, mutually distinct options that plausibly complete the task.',
    '- Write in the user\'s language. Keep questions short.',
    '- Never include an "I don\'t know" option — the host appends one automatically.',
    '',
    '--- USER MESSAGE START ---',
    text,
    '--- USER MESSAGE END ---',
  ].join('\n')
}

function rewritePrompt(text, understanding, answers) {
  const answerLines = answers.map((item, index) => `${index + 1}. Q: ${item.question}\n   A: ${item.answer}`)
  return [
    'You are a request rewriter inside a coding agent. Combine the original request and the user\'s clarification answers into one final task brief. You MUST NOT answer the task or add unstated requirements.',
    '',
    'Output rules:',
    '- Respond with the rewritten brief ONLY.',
    '- Keep the user\'s language (Chinese → Chinese, English → English).',
    '- Structure: 目标/Goal, then 约束/Constraints, then 完成标准/Completion criteria (short labelled sections).',
    '- Any parameter that is still unknown MUST be preserved verbatim as a placeholder "[待补充: …]" (Chinese) or "[TBD: …]" (English) — never guess, never drop it.',
    '',
    '--- ORIGINAL REQUEST ---',
    text,
    '--- UNDERSTANDING ---',
    understanding,
    '--- CLARIFICATION ANSWERS ---',
    answerLines.length > 0 ? answerLines.join('\n') : '(none — the user skipped the questions)',
    '--- END ---',
  ].join('\n')
}

const FALLBACK_CLARITY_NOTE = {
  zh: '（Pre-work：未能弹出澄清面板，未确认的参数已保留为占位符，可直接继续补充。）',
  en: '(Pre-work: the clarification panel could not be shown; unconfirmed parameters are kept as placeholders — you may continue and add them later.)',
}

/* ------------------------------------------------------------------ */
/* Clarification loop (A4)                                             */
/* ------------------------------------------------------------------ */

const IDK_ZH = '我不知道，你替我定'
const IDK_EN = "I don't know, you decide for me"

/** Detect the dominant script of the user text. */
function isChineseText(text) {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  return cjk * 2 > text.length
}

function askPlaceholderNote(text) {
  return isChineseText(text) ? FALLBACK_CLARITY_NOTE.zh : FALLBACK_CLARITY_NOTE.en
}

/**
 * Ask the clarification questions through `ctx.userQuestions`, appending the
 * mandatory "I don't know" option to every question.
 * @returns {Promise<{ ok: boolean, answers?: Array<{question: string; answer: string}>, note?: string }>}
 */
async function askClarificationQuestions(ctx, agent, signal, structured, text) {
  const userQuestions = ctx.get('userQuestions')
  if (!userQuestions || typeof userQuestions.ask !== 'function') {
    return { ok: false, note: 'userQuestions service is unavailable' }
  }
  const questions = structured.questions.slice(0, 3).map((item, index) => {
    const idk = isChineseText(text) ? IDK_ZH : IDK_EN
    const options = [...(item.options ?? []).slice(0, 3).map(label => ({ label })), { label: idk }]
    return { id: `pre-work-q${index}`, question: item.question, options, multiSelect: false }
  })
  let answer
  try {
    answer = await userQuestions.ask({ questions, agent, signal })
  } catch (error) {
    return { ok: false, note: `clarification panel failed: ${String(error?.message ?? error)}` }
  }
  const byId = new Map((answer?.answers ?? []).map(item => [item.id, item]))
  const answers = []
  for (const question of questions) {
    const entry = byId.get(question.id)
    const selected = entry?.selected?.[0]
    const custom = entry?.custom
    const answered = custom ?? selected
    if (!answered || answered === '' ) continue
    const skipped = answered === (isChineseText(text) ? IDK_ZH : IDK_EN)
    answers.push({
      question: question.question,
      answer: skipped ? '[待补充: 用户未确定]' : answered,
    })
  }
  // A skipped panel is not an error — the rewrite keeps placeholders.
  return { ok: true, answers }
}

/* ------------------------------------------------------------------ */
/* Model routing service (B4)                                          */
/* ------------------------------------------------------------------ */

const ROLES = ['polish', 'clarify']

function describeRoute(route, note, agent, i18n) {
  if (!route) {
    if (note && note !== 'inherit') {
      return i18n.inheritUnavailable(agent, note)
    }
    return i18n.inherit(agent)
  }
  return `${route.provider} / ${route.model}${route.reasoningEffort ? ` (effort: ${route.reasoningEffort})` : ''}`
}

function createI18n() {
  const t = {
    inherit(agent) {
      const parent = agent?.options ?? {}
      return parent.provider && parent.model
        ? `inherit main agent (current: ${parent.provider}/${parent.model}) / 继承主 Agent（当前：${parent.provider}/${parent.model}）`
        : 'inherit main agent / 继承主 Agent'
    },
    inheritUnavailable(agent, note) {
      return `${t.inherit(agent)} — saved config unavailable: ${note}`
    },
  }
  return t
}

/**
 * Session-scoped model overrides for the two helper roles. Exposed on the
 * host context as `preWorkModelConfig` (with a `preWorkModel` alias) (B4).
 */
function createModelConfigService(ctx, config) {
  /** @type {Map<string, {polish?: object, clarify?: object, updatedAt: number}>} */
  const sessionOverrides = new Map()

  const effective = (sessionId, role) => {
    const override = sessionOverrides.get(sessionId)
    return override?.[role] ?? config?.[role]
  }

  const service = {
    /** Read the effective config for one role in one session (session > global > inherit). */
    getSession(sessionId) {
      return sessionOverrides.get(sessionId) ?? null
    },
    /** Write a session-scoped override. */
    setSession(sessionId, patch) {
      const next = { ...(sessionOverrides.get(sessionId) ?? {}), ...patch, updatedAt: Date.now() }
      sessionOverrides.set(sessionId, next)
      return next
    },
    /** Clear the session-scoped override (back to global / inherit). */
    clearSession(sessionId) {
      return sessionOverrides.delete(sessionId)
    },
    /** Resolve a validated child route for one role; falls back to inherit on any failure (B5). */
    async resolveRoute(agent, role, signal) {
      const sessionId = agent?.session?.id ?? agent?.sessionId
      const configured = effective(sessionId, role)
      const resolved = await resolveConfiguredRoute(ctx, agent, role, configured, signal)
      if (!resolved.route && configured && (configured.provider || configured.model)) {
        console.warn(`[dsh-pre-work]${resolved.note} — falling back to inherit`)
      }
      return resolved
    },
    /** Status text for the /pre-work-model panel header. */
    async describe(agent, signal) {
      const i18n = createI18n()
      const lines = []
      for (const role of ROLES) {
        const sessionId = agent?.session?.id ?? agent?.sessionId
        const { route, note } = await service.resolveRoute(agent, role, signal)
        const origin = sessionOverrides.has(sessionId) ? ' [session]' : ''
        lines.push(`${role}: ${describeRoute(route, note, agent, i18n)}${origin}`)
      }
      return lines.join('\n')
    },
  }
  return service
}

/* ------------------------------------------------------------------ */
/* Pre-step handler (Module A)                                         */
/* ------------------------------------------------------------------ */

function createPreStepHandler(ctx, config, modelService) {
  /** WeakMap<agent, last processed turn> — the A1 first-only gate. */
  const processedTurns = new WeakMap()

  return async function preStepHandler({ agent, messages, turn, step, signal }, next) {
    try {
      // A1: once per turn. `every-message` is an explicit debug escape hatch.
      if (config.mode !== 'every-message') {
        const last = processedTurns.get(agent)
        if (step !== 0 || last === turn) return next()
        processedTurns.set(agent, turn)
      }

      const text = extractText(messages)
      if (!text) return next()

      // A2/A8: answers, corrections, supplements and "continue" pass untouched.
      if (looksLikeFollowUp(text)) return next()

      // A3: already-structured task books pass untouched (zero-cost fast lane).
      if (looksStructured(text)) return next()

      // L1: one merged judge subagent call decides the branch.
      const { route: judgeRoute, note: judgeNote } = await modelService.resolveRoute(agent, 'polish', signal)
      const judged = await runHelperSubagent(ctx, agent, {
        label: 'pre-work: judge',
        promptText: judgePrompt(text),
        route: judgeRoute,
        outputSchema: JUDGE_SCHEMA,
        signal,
      })
      if (!judged.ok || !judged.structured) {
        // A6: helper infrastructure failed — warn loud, never silently degrade into a rewrite.
        console.warn(`[dsh-pre-work]judge unavailable, passing through unchanged (${judged.note ?? judgeNote ?? 'unknown'})`)
        return next()
      }
      if (judged.structured.isNewTask !== true) return next()

      if (judged.structured.isClear === true) {
        // A5: clear but informal — polish into the structured brief.
        const { route } = await modelService.resolveRoute(agent, 'polish', signal)
        const polished = await runHelperSubagent(ctx, agent, {
          label: 'pre-work: polish',
          promptText: polishPrompt(text),
          route,
          signal,
        })
        if (!polished.ok || !polished.text) {
          console.warn(`[dsh-pre-work]polish failed, passing through unchanged (${polished.note ?? 'unknown'})`)
          return next()
        }
        const downstream = await next()
        if (downstream.kind !== 'enter') return downstream
        return withRewrittenText(downstream, polished.text)
      }

      // A4: ambiguous — clarify first.
      const { route: clarifyRoute } = await modelService.resolveRoute(agent, 'clarify', signal)
      const clarified = await runHelperSubagent(ctx, agent, {
        label: 'pre-work: clarify',
        promptText: clarifyPrompt(text),
        route: clarifyRoute,
        outputSchema: CLARIFY_SCHEMA,
        signal,
      })
      if (!clarified.ok || !clarified.structured) {
        console.warn(`[dsh-pre-work]clarify unavailable, passing through unchanged (${clarified.note ?? 'unknown'})`)
        return next()
      }

      const asked = await askClarificationQuestions(ctx, agent, signal, clarified.structured, text)

      // Rewrite with whatever answers arrived (possibly none → placeholders).
      const { route: rewriteRoute } = await modelService.resolveRoute(agent, 'clarify', signal)
      const rewritten = await runHelperSubagent(ctx, agent, {
        label: 'pre-work: rewrite',
        promptText: rewritePrompt(text, clarified.structured.understanding ?? '', asked.answers ?? []),
        route: rewriteRoute,
        signal,
      })
      if (!rewritten.ok || !rewritten.text) {
        console.warn(`[dsh-pre-work]rewrite failed, passing through unchanged (${rewritten.note ?? 'unknown'})`)
        return next()
      }
      const finalText = asked.ok
        ? rewritten.text
        : `${rewritten.text}\n\n${askPlaceholderNote(text)}`
      const downstream = await next()
      if (downstream.kind !== 'enter') return downstream
      return withRewrittenText(downstream, finalText)
    } catch (error) {
      // Any unexpected failure must never wedge the agent loop: warn and pass through.
      console.warn(`[dsh-pre-work]pre-step handler error, passing through unchanged: ${String(error?.stack ?? error)}`)
      return next()
    }
  }
}

/* ------------------------------------------------------------------ */
/* /pre-work-model command (Module B)                                  */
/* ------------------------------------------------------------------ */

const MAX_PANEL_OPTIONS = 9

/** Build the allowed route menu: policy-filtered, catalog-live, capped. */
async function buildRouteOptions(ctx, agent, signal) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.listProviders !== 'function') return { routes: [], note: 'llm service is unavailable' }
  const policy = findSessionPolicy(agent.session)
  const catalogKey = catalogCacheFor(agent)
  /** @type {Array<{provider: string; model: string}>} */
  const routes = []
  const parent = agent.options ?? {}
  const seen = new Set()
  const addRoute = (provider, model) => {
    const key = `${provider}/${model}`
    if (seen.has(key)) return
    seen.add(key)
    routes.push({ provider, model })
  }
  if (policy) {
    for (const route of policy) addRoute(route.provider, route.model)
  } else {
    addRoute(parent.provider, parent.model)
  }
  // Drop routes that vanished from the live catalog (B5).
  const live = []
  for (const route of routes) {
    try {
      const providers = await listProvidersCached(llm, catalogKey, signal)
      if (!providers.some(item => item.id === route.provider)) continue
      const models = await listModelsCached(llm, catalogKey, route.provider, signal)
      if (!models.some(item => item.id === route.model)) continue
    } catch {
      continue
    }
    live.push(route)
  }
  return { routes: live.slice(0, MAX_PANEL_OPTIONS), truncated: live.length > MAX_PANEL_OPTIONS }
}

async function persistGlobalConfig(ctx, patch) {
  const configEditor = ctx.get('configEditor')
  if (!configEditor || typeof configEditor.edit !== 'function') {
    throw new Error('configEditor service is unavailable — edit the global default in the plugin settings area instead')
  }
  const entry = configEditor.entries?.().find?.(row => row?.options?.id === name)
  if (!entry) throw new Error(`config entry "${name}" not found`)
  await configEditor.edit(entry, raw => ({ ...(raw ?? {}), ...patch }))
}

function createModelCommandHandler(ctx, config, modelService) {
  return async function handler(invocation) {
    const { agent, signal } = invocation
    // B6: when the module-A core cannot run (no subagents service), say so in the panel.
    const coreInactive = !ctx.get('subagents') || typeof ctx.get('subagents').startActivation !== 'function'
    const coreNote = coreInactive
      ? 'Pre-work core is NOT active (subagents service unavailable) — requests pass through unshaped. / Pre-work 核心未激活（subagents 服务不可用），请求将不做预处理。\n'
      : ''
    const status = await modelService.describe(agent, signal)
    const { routes, truncated } = await buildRouteOptions(ctx, agent, signal)
    const userQuestions = ctx.get('userQuestions')
    if (!userQuestions || typeof userQuestions.ask !== 'function') {
      // B6: pure-text fallback instead of an interactive panel.
      const catalogText = routes.length > 0
        ? routes.map(route => `- ${route.provider} / ${route.model}`).join('\n')
        : '- (no authorized models available / 无可用授权模型)'
      return {
        kind: 'success',
        text: `${coreNote}Pre-work subagent model routes / Pre-work 子 Agent 模型\n\n${status}\n\nAuthorized candidates (set globally in the plugin settings area) / 授权候选（在插件设置区配置全局默认）：\n${catalogText}${truncated ? `\n(+ more — truncated / 更多已截断)` : ''}`,
      }
    }
    if (routes.length === 0) {
      return { kind: 'success', text: `${coreNote}Pre-work subagent model routes / Pre-work 子 Agent 模型\n\n${status}\n\nNo authorized models to choose from — only inheritance is available in this session. / 本会话没有可选的授权模型，只能继承主 Agent。` }
    }
    const inheritLabel = 'inherit main agent / 继承主 Agent'
    const routeOptions = routes.map(route => ({ label: `${route.provider} / ${route.model}` }))
    const questions = [
      {
        id: 'polish_route',
        header: 'polish',
        question: 'Model for the POLISH helper / 润色子 Agent 使用哪个模型？',
        options: [{ label: inheritLabel }, ...routeOptions],
        multiSelect: false,
      },
      {
        id: 'clarify_route',
        header: 'clarify',
        question: 'Model for the CLARIFY helper / 澄清子 Agent 使用哪个模型？',
        options: [{ label: inheritLabel }, ...routeOptions],
        multiSelect: false,
      },
      {
        id: 'scope',
        question: 'Apply to / 应用范围？',
        options: [{ label: 'this session only / 仅本会话（recommended 默认）' }, { label: 'all sessions / 应用到所有会话' }],
        multiSelect: false,
      },
    ]
    let answer
    try {
      answer = await userQuestions.ask({ questions, agent, signal })
    } catch (error) {
      return { kind: 'error', text: `pre-work-model panel failed: ${String(error?.message ?? error)}` }
    }
    const byId = new Map((answer?.answers ?? []).map(item => [item.id, item]))
    const pick = (id) => byId.get(id)?.selected?.[0]
    const patch = {}
    const parseRoute = (selected) => {
      if (!selected || selected.startsWith('inherit')) return undefined
      const found = routes.find(route => `${route.provider} / ${route.model}` === selected)
      return found ? { provider: found.provider, model: found.model } : undefined
    }
    const polishRoute = parseRoute(pick('polish_route'))
    const clarifyRoute = parseRoute(pick('clarify_route'))
    if (polishRoute !== undefined) patch.polish = polishRoute
    if (clarifyRoute !== undefined) patch.clarify = clarifyRoute
    const scopeAll = pick('scope') === 'all sessions / 应用到所有会话'

    const sessionId = agent?.session?.id ?? agent?.sessionId
    const notes = []
    try {
      if (scopeAll) {
        const globalPatch = {}
        if (polishRoute) globalPatch.polish = polishRoute
        if (clarifyRoute) globalPatch.clarify = clarifyRoute
        await persistGlobalConfig(ctx, globalPatch)
        modelService.clearSession(sessionId)
        notes.push('global default updated / 全局默认已更新（本会话级覆盖已清除）')
      } else {
        modelService.setSession(sessionId, patch)
        notes.push('session override saved / 会话级设置已保存')
      }
    } catch (error) {
      // Never partially apply: report the failure, keep prior state.
      return { kind: 'error', text: `pre-work-model could not save: ${String(error?.message ?? error)} (no changes applied / 未应用任何更改)` }
    }

    const routeText = (route) => route ? `${route.provider} / ${route.model}` : 'inherit / 继承'
    const statusAfter = await modelService.describe(agent, signal)
    return {
      kind: 'success',
      text: `Pre-work subagent model routes updated / Pre-work 子 Agent 模型已更新\n\npolish: ${routeText(patch.polish)}\nclarify: ${routeText(patch.clarify)}\n\n${notes.join('\n')}\n\n${statusAfter}`,
    }
  }
}

/* ------------------------------------------------------------------ */
/* apply                                                               */
/* ------------------------------------------------------------------ */

/** Plugin entry. */
export function apply(ctx, config) {
  const effectiveConfig = { mode: 'first-only', ...config }

  // Optional-service availability report (explicit, never silent).
  const missing = OPTIONAL_SERVICES.filter(service => ctx.get(service) === undefined)
  if (missing.length > 0) {
    console.warn(`[dsh-pre-work]optional services unavailable at startup: ${missing.join(', ')} (features degrade loudly at use time)`)
  }

  // B4: expose the model-config service. The canonical name demanded by the
  // spec is `preWorkModelConfig`; `preWorkModel` stays as an alias so UI
  // integrations written against either name work.
  const modelService = createModelConfigService(ctx, effectiveConfig)
  if (typeof ctx.provide === 'function') {
    ctx.provide('preWorkModelConfig', modelService)
    try { ctx.provide('preWorkModel', modelService) } catch { /* alias is best-effort */ }
  } else {
    try { ctx.preWorkModelConfig = modelService } catch { /* host may freeze ctx */ }
  }
  // Module A: per-agent pre-step interception.
  ctx.on('agent/created', ({ agent }) => {
    const handler = createPreStepHandler(ctx, effectiveConfig, modelService)
    return agent.ctx.effect(() => agent.ctx.on('agent/pre-step', handler))
  })

  // Module B: /pre-work-model command.
  const commands = ctx.get('commands')
  if (commands && typeof commands.register === 'function') {
    const modelCommandHandler = createModelCommandHandler(ctx, effectiveConfig, modelService)
    commands.register({
      name: 'pre-work-model',
      description: 'Choose the model routes for pre-work helper subagents / 选择 Pre-work 子 Agent 的模型',
      input: { hint: '[subcommand]' },
      async handler(invocation) {
        return modelCommandHandler(invocation)
      },
    })
  } else {
    console.warn('[dsh-pre-work]commands service unavailable — /pre-work-model is not registered')
  }
}

export default apply
