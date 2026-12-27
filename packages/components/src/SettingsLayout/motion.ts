import { MOTION_EASE_UI } from '@clowdy/constants';

/*
 * How the settings window's views come and go:
 * - Nested panes slide in from the right while the layer underneath steps back to the left and fades out.
 * - Switching sections in the sidebar glides smoothly in the direction of the selection with a cross-fade.
 */

/** The length of the enter, the exit and the step back of a nested pane. */
const PANE_DURATION_S = 0.35;
/** How far a pane opened over another one starts to the right of its place, in px. */
export const SLIDE_IN = 32;
/** How far the view under a pane steps back to the left, in px. */
const SLIDE_OUT = -12;

/** How long an entering section takes to settle into place. */
const SECTION_ENTER_DURATION_S = 0.28;
/** How long an exiting section takes to fade out. */
const SECTION_EXIT_DURATION_S = 0.16;
/** Vertical travel of a section entering or exiting, in px. */
const SECTION_SLIDE_IN = 16;
const SECTION_SLIDE_OUT = 12;

/** The transition of a view that moves because a pane opened over it or went away. */
export function paneTransition(reducedMotion: boolean | null) {
    return { duration: reducedMotion ? 0 : PANE_DURATION_S, ease: MOTION_EASE_UI };
}

/** The transition of a section entering into place. */
export function sectionEnterTransition(reducedMotion: boolean | null) {
    return { duration: reducedMotion ? 0 : SECTION_ENTER_DURATION_S, ease: MOTION_EASE_UI };
}

/** Where a view rests: in place, or, once a pane is open over it, stepped back and gone. */
export function layerRest(covered: boolean, reducedMotion: boolean | null) {
    return {
        opacity: covered ? 0 : 1,
        x: covered && !reducedMotion ? SLIDE_OUT : 0,
        y: 0,
    };
}

export interface SectionExitInput {
    direction: number;
    reducedMotion: boolean | null;
}

export interface PaneExitInput extends SectionExitInput {
    sectionExiting: boolean;
}

export const sectionVariants = {
    enter: ({ direction, reducedMotion }: SectionExitInput) =>
        reducedMotion ? { opacity: 1, x: 0, y: 0 } : { opacity: 0, x: 0, y: direction * SECTION_SLIDE_IN },
    exit: ({ direction, reducedMotion }: SectionExitInput) =>
        reducedMotion
            ? { opacity: 1, x: 0, y: 0, transition: { duration: 0 } }
            : {
                  opacity: 0,
                  x: 0,
                  y: -direction * SECTION_SLIDE_OUT,
                  transition: { duration: SECTION_EXIT_DURATION_S, ease: MOTION_EASE_UI },
              },
};

export const paneVariants = {
    enter: ({ reducedMotion }: PaneExitInput) =>
        reducedMotion ? { opacity: 1, x: 0, y: 0 } : { opacity: 0, x: SLIDE_IN, y: 0 },
    exit: ({ direction, reducedMotion, sectionExiting }: PaneExitInput) => {
        if (reducedMotion) {
            return { opacity: 1, x: 0, y: 0, transition: { duration: 0 } };
        }
        if (sectionExiting) {
            return {
                opacity: 0,
                x: 0,
                y: -direction * SECTION_SLIDE_OUT,
                transition: { duration: SECTION_EXIT_DURATION_S, ease: MOTION_EASE_UI },
            };
        }
        return {
            opacity: 0,
            x: SLIDE_IN,
            y: 0,
            transition: paneTransition(reducedMotion),
        };
    },
};
