/**
 * Stable client contract for GRIX Speech Engine.
 * Shared by GRIX Code and the future native GRIXDroid client.
 */
export type SpeechEngine = "auto" | "qwen" | "whisper" | "naijavox";

export interface SpeechTranscriptionOptions {
  /** Leave undefined to let the selected recognizer detect the language. */
  language?: string;
  /** Runs a second model and adds latency/compute cost. */
  compare?: boolean;
  /** Auto routes Nigerian-language hints to NaijaVox, Qwen-supported languages to Qwen, and other or unhinted languages to Whisper. */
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
  /** Model execution time, not the uploaded recording's duration. */
  processing_seconds: number;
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
