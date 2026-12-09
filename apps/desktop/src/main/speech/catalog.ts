import type { SpeechModelInfo } from '../../shared/speech';

/** One file of a model, pinned by size and SHA-256 so a changed or truncated download is refused. */
export interface SpeechModelFile {
    name: string;
    size: number;
    sha256: string;
}

export interface SpeechModel extends SpeechModelInfo {
    /** Where the files are downloaded from: `<base>/<file name>`, at a fixed revision of the repository. */
    base: string;
    files: readonly SpeechModelFile[];
    /** The roles of the files, as the recognizer's configuration names them. */
    encoder: string;
    decoder: string;
    joiner: string;
    tokens: string;
}

const PARAKEET_REVISION = 'ed5d745623472f97cfc2e6c2916ee248798fc5a8';
const PARAKEET_FILES: readonly SpeechModelFile[] = [
    {
        name: 'encoder.int8.onnx',
        size: 652_282_294,
        sha256: '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479',
    },
    {
        name: 'decoder.int8.onnx',
        size: 11_845_274,
        sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5',
    },
    {
        name: 'joiner.int8.onnx',
        size: 6_355_277,
        sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98',
    },
    {
        name: 'tokens.txt',
        size: 93_939,
        sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
    },
];

/**
 * NVIDIA's Parakeet TDT 0.6B v3 (CC BY 4.0) in the int8 ONNX export the Sherpa-ONNX project publishes: 25 European
 * languages, Russian and English among them, with punctuation and capitals. Pinned to one revision; raising it means new
 * sizes and hashes, which the Hugging Face API lists (`/api/models/<repo>/tree/<revision>`, `lfs.oid`).
 */
export const PARAKEET_V3: SpeechModel = {
    id: 'parakeet-tdt-0.6b-v3-int8',
    name: 'Parakeet TDT 0.6B v3',
    credit: 'NVIDIA, CC BY 4.0',
    url: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3',
    size: PARAKEET_FILES.reduce((total, file) => total + file.size, 0),
    base: `https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/${PARAKEET_REVISION}`,
    files: PARAKEET_FILES,
    encoder: 'encoder.int8.onnx',
    decoder: 'decoder.int8.onnx',
    joiner: 'joiner.int8.onnx',
    tokens: 'tokens.txt',
};

/** What the page is told about a model: no download addresses. */
export function modelInfo({ id, name, credit, url, size }: SpeechModel): SpeechModelInfo {
    return { id, name, credit, url, size };
}
