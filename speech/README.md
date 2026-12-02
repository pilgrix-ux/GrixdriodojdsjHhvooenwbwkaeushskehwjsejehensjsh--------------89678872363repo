# GRIXDroid speech integration

This folder defines the client contract for GRIX speech recognition. It does not load a cloud model or claim to provide offline speech recognition yet.

## Important repository boundary

The current GRIXDroid repository is a Vite/browser virtual-phone workspace. It is not currently a native Android application project. A browser virtual phone cannot load a native Android ASR runtime such as Sherpa-ONNX as though it were an Android APK.

For that reason, this first change adds only the stable TypeScript request/response contract. The eventual native GRIXDroid client must own a separate on-device inference adapter and model files. It must continue to work with airplane mode enabled and must not silently send recordings to the cloud.

## Offline implementation direction

- Evaluate Sherpa-ONNX and other distributable on-device runtimes against the same verified GRIX test set.
- Select compact quantized models per device capability and language coverage.
- Keep model files versioned/downloadable separately from the app package where licensing and storage allow.
- Provide explicit user control over cloud transcription; offline mode must never fall back to network recognition.
- Keep microphone audio local by default, and document any retention behavior.

## Shared response contract

See contract.ts. The cloud service currently supports auto, qwen, and whisper. Nemotron is not exposed until its adapter is implemented and validated.

The contract deliberately does not contain an accuracy/confidence field. Cross-engine text agreement is only a disagreement signal; it is not proof that either transcript is correct.
