/**
 * Stable client contract for GRIX Speech Engine.
 * Kept independent from the browser virtual-phone runtime so a future native
 * Android client can implement the same request/response shape.
 */
export type SpeechEngine = "auto" | "qwen" | "whisper";

export interface SpeechTranscriptionOptions {
  /** Leave undefined to let the recognizer detect the language. */
  language?: string;
  /** Runs a second model and adds latency/compute cost. */
  compare?: boolean;
  /** Defaults to auto (Qwen primary in the first cloud service release). */
  engine?: SpeechEngine;
}

export interface SpeechVerification {
  compared_engines: string[];
  /** Text similarity only; this is not a calibrated confidence score. */
  text_agreement: number;
  disagreement_detected: boolean;
  note: string;
}

export interface SpeechTranscription {
  text: string;
  language: string | null;
  engine: string;
  model: string;
  duration_seconds: number;
  verification: SpeechVerification | null;
}

export interface SpeechEngineHealth {
  status: string;
  service: string;
  engines: Array<{
    name: string;
    installed: boolean;
    loaded: boolean;
    role: string;
  }>;
}
