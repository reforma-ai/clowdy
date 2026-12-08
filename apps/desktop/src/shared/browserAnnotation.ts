import type { BrowserAnnotation } from '@clowdy/protocol';

export type BrowserAnnotationCommand =
    | { type: 'start' | 'stop'; tabId: string; owner: string; sessionId?: string }
    | { type: 'poll' | 'dismiss'; tabId: string; owner: string }
    | { type: 'editor'; tabId: string; owner: string; annotationId?: string }
    /** Return the open comment to an accepted selection, or a saved comment to its stored one (no sequence). */
    | { type: 'select'; tabId: string; owner: string; sequence?: number }
    | { type: 'position'; tabId: string; owner: string; annotationId: string }
    | { type: 'bind'; tabId: string; owner: string; sequence: number; annotationId: string }
    | {
          type: 'markers';
          tabId: string;
          owner: string;
          markers: BrowserAnnotation[];
          sequence?: number;
          annotationId?: string;
      };

export type BrowserAnnotationSelection = {
    sequence: number;
    pin?: BrowserAnnotationPosition;
    annotationId?: string;
    target: BrowserAnnotation['target'];
    viewport: BrowserAnnotation['viewport'];
    page: BrowserAnnotation['page'];
    image: string;
    /** A changed selection of the comment already open in the editor, with its fresh screenshot. */
    retarget?: boolean;
};

export type BrowserAnnotationPosition = { x: number; y: number; viewport: BrowserAnnotation['viewport'] };

export interface BrowserAnnotationResult {
    active?: boolean;
    selection?: BrowserAnnotationSelection;
    markerId?: string;
    markerAnchor?: BrowserAnnotationPosition;
    markerHover?: { id: string; position: BrowserAnnotationPosition } | null;
    position?: BrowserAnnotationPosition | null;
    outsideClick?: boolean;
    suspended?: boolean;
    reason?: 'sensitive-surface' | 'capture-changed' | 'capture-too-large' | 'unavailable' | 'retarget-failed';
}

export interface BrowserAnnotationEvent {
    sessionId?: string;
    tabId: string;
    owner: string;
    result: BrowserAnnotationResult;
}
