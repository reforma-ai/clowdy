# Silero VAD

Bundled offline model for live dictation (`CLO-722`), MIT licensed by the Silero Team.
No model download or network call occurs at runtime.

- Source: https://github.com/snakers4/silero-vad/tree/84768cefdf5a3852400e9d8237f7315d14b64a08 (v5.1)
- Original file: `src/silero_vad/data/silero_vad.onnx`
- Download: https://raw.githubusercontent.com/snakers4/silero-vad/84768cefdf5a3852400e9d8237f7315d14b64a08/src/silero_vad/data/silero_vad.onnx
- Size: 2,327,524 bytes
- SHA-256: `2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f`
- License: `LICENSE` copied from the same revision

`scripts/main-bundle.ts` copies the model and its notices next to the utility worker
in development. Packaged shells put the model and notices in `Resources/speech/vad` outside ASAR so native ONNX Runtime can open them. This bridge requires a new shell release; older shells omit the
optional methods and the renderer retains its previous rolling preview and final full-recording dictation.
