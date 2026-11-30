/**
 * Type declarations for the `dsh-pre-work` plugin surface. Runtime values live in
 * `lib/index.js`; these types document the duck-typed host contracts the
 * plugin relies on (see README for the full API table).
 */

export interface ChildRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface SessionModelOverride {
  polish?: { provider: string; model: string; reasoningEffort?: string }
  clarify?: { provider: string; model: string; reasoningEffort?: string }
  shared?: boolean
  updatedAt: number
}

export interface ResolvedRoute {
  /** Undefined means "inherit the main agent route" (with a note explaining why, when a saved config was rejected). */
  route?: ChildRoute
  note: string
}

export interface PreWorkModelService {
  /** Read the session-scoped override (null when none). */
  getSession(sessionId: string): SessionModelOverride | null
  /** Write a session-scoped override; returns the merged record. */
  setSession(sessionId: string, patch: Partial<SessionModelOverride>): SessionModelOverride
  /** Clear the session-scoped override. */
  clearSession(sessionId: string): boolean
  /** Resolve the validated child route for a role ("polish" | "clarify"); inherits on any failure. */
  resolveRoute(agent: unknown, role: 'polish' | 'clarify', signal?: AbortSignal): Promise<ResolvedRoute>
  /** Whether the "both roles use the same model" toggle is on for this session. */
  sharedEnabled(sessionId: string): boolean
  /** Human-readable status for both roles (used by /pre-work-model). */
  describe(agent: unknown, signal?: AbortSignal): Promise<string>
}

/** Exposed on the host context as `ctx.preWorkModelConfig` (alias: `ctx.preWorkModel`). */
export interface HostContext {
  preWorkModelConfig?: PreWorkModelService
  preWorkModel?: PreWorkModelService
}

export interface PreWorkConfig {
  mode: 'first-only' | 'every-message'
  polish?: { provider?: string; model?: string; reasoningEffort?: string }
  clarify?: { provider?: string; model?: string; reasoningEffort?: string }
}

export const name: string
export const Config: unknown
export function apply(ctx: unknown, config: PreWorkConfig): void
export default apply
