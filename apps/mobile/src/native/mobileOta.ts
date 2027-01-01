import { registerPlugin } from '@capacitor/core';
import { makeAutoObservable, runInAction } from 'mobx';

import type { MobileWebOta } from '@clowdy/app/platform/mobileHooks';
import type { ReleaseChannel } from '@clowdy/protocol';

interface WebOtaState {
    enabled: boolean;
    channel: ReleaseChannel;
    shellVersion: string;
    activeVersion: number | null;
    activeChannel: ReleaseChannel | null;
    usingOta: boolean;
    canSelectDev: boolean;
    readyVersion: number | null;
    readyChannel: ReleaseChannel | null;
    lastError: string | null;
}

type WebOtaCheck =
    | { status: 'disabled' }
    | { status: 'current'; channel: ReleaseChannel; version: number | null }
    | { status: 'ready'; channel: ReleaseChannel; version: number }
    | { status: 'shell-update-required'; channel: ReleaseChannel; version: number; minShell: string };

/** The shell downloads, verifies and rolls back bundles by itself (`ClowdyWebOtaPlugin` on Android and iOS). */
export interface WebOtaPlugin {
    getState(): Promise<WebOtaState>;
    setChannel(options: { channel: ReleaseChannel }): Promise<WebOtaState>;
    checkAndInstall(options: { channel?: ReleaseChannel; allowDowngrade?: boolean }): Promise<WebOtaCheck>;
    applyUpdate(): Promise<void>;
    confirmBoot(): Promise<void>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class MobileOta implements MobileWebOta {
    enabled = false;
    channel: ReleaseChannel = 'stable';
    canSelectDev = false;
    shellVersion = '';
    activeVersion: number | null = null;
    activeChannel: ReleaseChannel | null = null;
    usingOta = false;
    ready: MobileWebOta['ready'] = null;
    shellUpdateRequired: MobileWebOta['shellUpdateRequired'] = null;
    lastError: string | null = null;
    /** Checks that run or wait for the one before. */
    private checks = 0;
    /** The latest check, which another request for the same thing joins. */
    private latest: { switches: number; allowDowngrade: boolean; result: Promise<void> } | undefined;
    /** Counts the switches of the channel: what was asked before the last one is out of date. */
    private switches = 0;

    constructor(private readonly plugin: WebOtaPlugin) {
        makeAutoObservable<MobileOta, 'plugin' | 'latest' | 'switches'>(this, {
            plugin: false,
            latest: false,
            switches: false,
        });
    }

    get checking(): boolean {
        return this.checks > 0;
    }

    async refreshState(): Promise<void> {
        const { switches } = this;
        const state = await this.plugin.getState();
        if (switches === this.switches) this.take(state);
    }

    async confirmBoot(): Promise<void> {
        await this.plugin.confirmBoot();
    }

    check({ allowDowngrade = false }: { allowDowngrade?: boolean } = {}): Promise<void> {
        const { latest, switches } = this;
        if (latest?.switches === switches && (latest.allowDowngrade || !allowDowngrade)) return latest.result;

        this.checks++;
        // One at a time: a download for the channel before the switch must not finish after the one for the new channel.
        const result = (latest?.result ?? Promise.resolve())
            .catch(() => undefined)
            .then(() => this.run(switches, allowDowngrade))
            .finally(() => {
                runInAction(() => this.checks--);
                if (this.latest?.result === result) this.latest = undefined;
            });
        this.latest = { switches, allowDowngrade, result };
        return result;
    }

    async setChannel(channel: ReleaseChannel): Promise<void> {
        const before = this.channel;
        const current = ++this.switches;
        // At once, so the picker and the account's choice agree before the shell answers.
        this.channel = channel;
        this.shellUpdateRequired = null;
        this.lastError = null;
        try {
            const state = await this.plugin.setChannel({ channel });
            if (current !== this.switches) return;
            this.take(state);
        } catch (error) {
            if (current === this.switches) runInAction(() => (this.channel = before));
            throw error;
        }
        // The channel is kept by now: offline, `lastError` says so and a later check goes on.
        await this.check({ allowDowngrade: true }).catch(() => undefined);
    }

    async applyUpdate(): Promise<void> {
        await this.plugin.applyUpdate();
    }

    private async run(switches: number, allowDowngrade: boolean): Promise<void> {
        const isCurrent = () => switches === this.switches;
        try {
            await this.refreshState();
            if (!this.enabled || !isCurrent()) return;

            const { channel, activeChannel } = this;
            const found = await this.plugin.checkAndInstall({
                channel,
                // A switch made offline still has to bring the older bundle of its channel.
                allowDowngrade: allowDowngrade || (activeChannel !== null && activeChannel !== channel),
            });
            await this.refreshState();
            runInAction(() => {
                if (!isCurrent()) return;
                this.lastError = null;
                this.shellUpdateRequired =
                    found.status === 'shell-update-required'
                        ? { channel: found.channel, version: found.version, minShell: found.minShell }
                        : null;
            });
        } catch (error) {
            runInAction(() => {
                if (isCurrent()) this.lastError = errorText(error);
            });
            throw error;
        }
    }

    private take(state: WebOtaState): void {
        const { readyVersion, readyChannel } = state;
        this.enabled = state.enabled;
        this.channel = state.channel;
        this.canSelectDev = state.canSelectDev;
        this.shellVersion = state.shellVersion;
        // Android names the bundle of the next launch as the active one: this page still runs what it named before.
        if (readyVersion === null || readyVersion !== state.activeVersion || readyChannel !== state.activeChannel) {
            this.activeVersion = state.activeVersion;
            this.activeChannel = state.activeChannel;
            this.usingOta = state.usingOta;
        }
        // A bundle of the other channel waits for the check that replaces it.
        this.ready =
            readyVersion !== null && readyChannel === state.channel
                ? { channel: readyChannel, version: readyVersion }
                : null;
    }
}

export const mobileOta = new MobileOta(registerPlugin<WebOtaPlugin>('ClowdyWebOta'));
