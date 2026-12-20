import type { BrowserBounds } from './browser';

export const ANNOTATION_SURFACE = {
    set: 'desktop:annotation-surface-set',
    state: 'desktop:annotation-surface-state',
    ready: 'desktop:annotation-surface-ready',
    action: 'desktop:annotation-surface-action',
} as const;

export interface AnnotationSurfaceModel {
    id: string;
    text: string;
    preview?: boolean;
    origin?: 'left' | 'right' | 'top' | 'bottom';
    footer?: { count: number; canDiscard: boolean };
    warning?: number;
    editing: boolean;
    pending: boolean;
    canSave: boolean;
    status?: string;
    error?: string;
    dark: boolean;
    maxHeight: number;
}
export type AnnotationSurfaceAction =
    | { type: 'text'; text: string }
    | { type: 'size'; height: number }
    | { type: 'save' | 'cancel' | 'delete' }
    | { type: 'send' | 'discard' };
export interface AnnotationSurfaceBridge {
    set(id: string, model: AnnotationSurfaceModel | null, bounds: BrowserBounds | null): Promise<void>;
    onAction(listener: (id: string, action: AnnotationSurfaceAction) => void): () => void;
}
export interface AnnotationSurfaceChildBridge {
    ready(): Promise<AnnotationSurfaceModel | null>;
    onState(listener: (model: AnnotationSurfaceModel | null) => void): () => void;
    action(id: string, action: AnnotationSurfaceAction): void;
}
