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

/** The public half of an SSH key whose private half never leaves the secure hardware of this device. */
export interface NativeHardwareSshKey {
    id: string;
    name: string;
    /** Base64 of the 65-byte uncompressed X9.62 P-256 public key point (0x04 || X || Y). */
    publicKeyPointBase64: string;
    backing: 'secure-enclave' | 'strongbox' | 'keystore';
    /** Unix time in milliseconds. */
    createdAt: number;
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
    /** Uses the same native Space-icon presentation as background pushes on Android and iOS. */
    showStatusNotification(options: {
        id: number;
        title: string;
        body: string;
        kind: 'completion' | 'attention' | 'failure' | 'reply' | 'ssh-approval';
        space?: string;
        sound: boolean;
        machineId?: string;
        eventId?: string;
        extra: { projectId: string; chatId: string; daemonId?: string };
    }): Promise<void>;
    removeStatusNotification(options: { chatId: string; machineId?: string }): Promise<void>;
    /** Removes conversation notification shortcuts (Android) when signing out so chat titles do not linger in the launcher. */
    clearStatusNotifications(): Promise<void>;
    takePushSyncNeeded(): Promise<{ needed: boolean }>;
    /** Stores a rasterized Space avatar PNG under each `(machineId, projectId)` cache key for native notifications. */
    cacheSpaceIcon(options: { keys: string[]; pngBase64: string }): Promise<void>;
    /** Removes cached Space avatar PNGs for the given keys. */
    clearSpaceIcon(options: { keys: string[] }): Promise<void>;
    sshKeyCapabilities(): Promise<{
        supported: boolean;
        biometric: 'faceId' | 'touchId' | 'biometrics' | 'none';
        hardwareBacked: boolean;
    }>;
    /** Never asks for biometrics. */
    sshKeyList(): Promise<{ keys: NativeHardwareSshKey[] }>;
    sshKeyCreate(options: { name: string }): Promise<{ key: NativeHardwareSshKey }>;
    sshKeyDelete(options: { id: string }): Promise<void>;
    /**
     * Asks for the user's presence on every call, then signs the SHA-256 of the data with ECDSA.
     * Rejects with the message `Cancelled` when the prompt is dismissed.
     */
    sshKeySign(options: { id: string; dataBase64: string; prompt: string }): Promise<{ signatureDerBase64: string }>;
    addListener<K extends keyof NativeEvents>(
        eventName: K,
        listener: (event: NativeEvents[K]) => void
    ): Promise<PluginListenerHandle>;
}

export const ClowdyNative = registerPlugin<ClowdyNativePlugin>('ClowdyNative');
export const isNativeMobile = (): boolean => Capacitor.isNativePlatform();
