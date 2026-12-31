import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core';

export interface NativeEvents {
    httpStreamChunk: { requestId: string; chunkBase64: string };
    httpStreamEnd: { requestId: string; error?: string };
    wsOpen: { socketId: string; protocol: string };
    wsMessage: { socketId: string; data: string; isBinary: boolean };
    wsBuffered: { socketId: string; bufferedAmount: number };
    wsError: { socketId: string; message: string };
    wsClose: { socketId: string; code: number; reason: string; wasClean: boolean };
}

/** Shared wire contract implemented by the inline Swift and Kotlin plugins. */
export interface ClowdyNativePlugin {
    httpRequest(options: {
        requestId: string;
        url: string;
        method: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
        timeoutMs?: number;
        redirect?: 'error' | 'follow';
    }): Promise<{
        status: number;
        statusText: string;
        headers: Record<string, string>;
        bodyBase64: string;
        redirected?: boolean;
    }>;
    httpCancel(options: { requestId: string }): Promise<void>;
    httpStreamStart(options: {
        requestId: string;
        url: string;
        method: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
        timeoutMs?: number;
    }): Promise<{ status: number; statusText: string; headers: Record<string, string> }>;
    httpStreamCancel(options: { requestId: string }): Promise<void>;
    wsConnect(options: {
        socketId: string;
        url: string;
        headers: Record<string, string>;
        protocols?: string[];
    }): Promise<void>;
    wsSend(options: { socketId: string; data: string; isBinary: boolean }): Promise<{ bufferedAmount: number }>;
    wsClose(options: { socketId: string; code?: number; reason?: string }): Promise<void>;
    wsCloseAll(): Promise<void>;
    secretGet(options: { key: string }): Promise<{ value: string | null }>;
    secretSet(options: { key: string; value: string }): Promise<void>;
    secretDelete(options: { key: string }): Promise<void>;
    isPushConfigured(): Promise<{ configured: boolean }>;
    /** Android only. Uses the same native presentation as background pushes. */
    showStatusNotification(options: {
        id: number;
        title: string;
        body: string;
        kind: 'completion' | 'attention' | 'failure' | 'reply';
        space?: string;
        sound: boolean;
        machineId?: string;
        revision?: number;
        extra: { projectId: string; chatId: string; daemonId?: string };
    }): Promise<void>;
    removeStatusNotification(options: { chatId: string; machineId?: string; revision?: number }): Promise<void>;
    takePushSyncNeeded(): Promise<{ needed: boolean }>;
    addListener<K extends keyof NativeEvents>(
        eventName: K,
        listener: (event: NativeEvents[K]) => void
    ): Promise<PluginListenerHandle>;
}

export const ClowdyNative = registerPlugin<ClowdyNativePlugin>('ClowdyNative');
export const isNativeMobile = (): boolean => Capacitor.isNativePlatform();
