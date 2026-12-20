/** Speech-to-text for voice replies. Implementations: local Whisper CLIs, a cloud API, or none. */
export interface TranscriptionResult {
  text: string
  language: string | null
  durationMs: number
}

export interface Transcriber {
  readonly engine: string
  available(): Promise<{ ok: boolean; detail: string }>
  transcribe(
    audioPath: string,
    options?: { languageHint?: string | null; signal?: AbortSignal },
  ): Promise<TranscriptionResult>
}

export interface Clock {
  now(): number
}

export const systemClock: Clock = { now: () => Date.now() }
