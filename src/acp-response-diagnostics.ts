export type EmptyResponseSource =
  | "acp-no-text"
  | "bridge-capture-lost"
  | "bridge-processing-removed"

export interface EmptyResponseDiagnostic {
  source: EmptyResponseSource
  acpChars: number
  bridgeChars: number
  cleanChars: number
}

/** Past this turn duration, an empty response is treated as a real failure
 * (an LLM turn never completes silently this fast; command dispatch does). */
export const SILENT_COMMAND_MAX_MS = 2000

/**
 * Signature of an OpenCode plugin command that executed without streaming:
 * a SLASH-SHAPED prompt turns ends almost instantly with end_turn, zero
 * chunks, zero tool calls and the result stays in the session history
 * (OpenCode sends nothing over ACP for plugin commands). Such responses must
 * NOT be retried with a fresh session — the retry would discard the thread's
 * session for nothing. Plain-text prompts keep the old empty-response retry.
 */
export function isSilentCommandExecution(params: {
  diagnostic: EmptyResponseDiagnostic | null
  hadToolActivity: boolean
  imageCount: number
  promptDurationMs: number
  query?: string
  maxDurationMs?: number
}): boolean {
  const maxDurationMs = params.maxDurationMs ?? SILENT_COMMAND_MAX_MS
  return (
    params.diagnostic?.source === "acp-no-text" &&
    typeof params.query === "string" &&
    params.query.startsWith("/") &&
    !params.hadToolActivity &&
    params.imageCount === 0 &&
    params.promptDurationMs <= maxDurationMs
  )
}

export function diagnoseEmptyResponse(
  acpResponse: string,
  bridgeResponse: string,
  cleanResponse: string,
): EmptyResponseDiagnostic | null {
  if (cleanResponse.length > 0) return null

  let source: EmptyResponseSource
  if (acpResponse.length === 0 && bridgeResponse.length === 0) {
    source = "acp-no-text"
  } else if (bridgeResponse.length === 0) {
    source = "bridge-capture-lost"
  } else {
    source = "bridge-processing-removed"
  }

  return {
    source,
    acpChars: acpResponse.length,
    bridgeChars: bridgeResponse.length,
    cleanChars: cleanResponse.length,
  }
}
