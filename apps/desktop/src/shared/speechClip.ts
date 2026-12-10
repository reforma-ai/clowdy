/**
 * Splitting a clip of speech at quiet places, with no Electron, Node or DOM: main's worker splits a clip into pieces the recognizer takes at once
 * (`main/speech/clip.ts`), and the page splits a long recording into clips the bridge takes (`SPEECH_BRIDGE_MAX_SECONDS`).
 */

/** How far back from a piece's end a split looks for a quiet place, in seconds. */
const SEARCH_SECONDS = 5;

/** The length of the windows compared for loudness while looking for that place, in seconds. */
const WINDOW_SECONDS = 0.1;

/**
 * Splits a clip into pieces of at most `pieceSeconds`, each cut at the quietest short window of its last seconds, so a cut falls between words where it
 * can. A clip within the limit is returned whole. The pieces are views of `samples`, in order, and together hold every sample.
 */
export function splitClip(samples: Float32Array, sampleRate: number, pieceSeconds: number): Float32Array[] {
    const limit = Math.floor(pieceSeconds * sampleRate);
    const search = Math.min(Math.floor(SEARCH_SECONDS * sampleRate), Math.floor(limit / 2));
    const window = Math.max(1, Math.floor(WINDOW_SECONDS * sampleRate));
    const pieces: Float32Array[] = [];
    let start = 0;

    while (samples.length - start > limit) {
        let cut = start + limit;
        let quietest = Number.POSITIVE_INFINITY;

        for (let end = start + limit; end - window >= start + limit - search; end -= window) {
            let energy = 0;

            for (let index = end - window; index < end; index++) energy += samples[index]! * samples[index]!;

            if (energy < quietest) {
                quietest = energy;
                cut = end - Math.floor(window / 2);
            }
        }

        pieces.push(samples.subarray(start, cut));
        start = cut;
    }

    pieces.push(samples.subarray(start));

    return pieces;
}

/** The texts of a clip's pieces as one, with single spaces between them. */
export function joinPieces(texts: readonly string[]): string {
    return texts
        .map(text => text.trim())
        .filter(Boolean)
        .join(' ');
}
