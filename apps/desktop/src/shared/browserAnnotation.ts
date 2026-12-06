import type { BrowserAnnotation } from '@clowdy/protocol';

export type BrowserAnnotationCommand =
    | { type: 'start' | 'stop' | 'poll' | 'dismiss'; tabId: string; owner: string }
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
    annotationId?: string;
    target: BrowserAnnotation['target'];
    viewport: BrowserAnnotation['viewport'];
    page: BrowserAnnotation['page'];
    image: string;
};

export interface BrowserAnnotationResult {
    active?: boolean;
    selection?: BrowserAnnotationSelection;
    markerId?: string;
    reason?: 'sensitive-surface' | 'capture-changed' | 'capture-too-large' | 'unavailable';
}

export interface BrowserAnnotationEvent {
    tabId: string;
    owner: string;
    result: BrowserAnnotationResult;
}
