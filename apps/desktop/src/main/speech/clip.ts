import { splitClip as splitAtQuiet } from '../../shared/speechClip';

export { joinPieces } from '../../shared/speechClip';

/** The longest piece the recognizer is given at once, in seconds: a long clip is split, and its pieces' texts joined. */
export const PIECE_SECONDS = 30;

/**
 * Splits a clip into pieces of at most `pieceSeconds`, each cut at the quietest short window of its last seconds, so a cut falls between words where it
 * can. A clip within the limit is returned whole.
 */
export function splitClip(samples: Float32Array, sampleRate: number, pieceSeconds = PIECE_SECONDS): Float32Array[] {
    return splitAtQuiet(samples, sampleRate, pieceSeconds);
}
