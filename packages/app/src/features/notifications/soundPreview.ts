import { makeAutoObservable } from 'mobx';

import { soundUrl } from './sounds';

/** Plays one bundled sound at a time for the settings, and says which one it is so that its row can offer Stop. */
export class SoundPreview {
    /** The sound that is playing now. */
    playing: string | undefined;
    #audio: HTMLAudioElement | undefined;
    readonly #create: (url: string) => HTMLAudioElement;

    constructor(create: (url: string) => HTMLAudioElement = url => new Audio(url)) {
        this.#create = create;
        makeAutoObservable(this);
    }

    /** Stops the sound if it is the one playing, else plays it from the start in place of whatever played. */
    toggle(sound: string): void {
        if (this.playing === sound) {
            this.stop();
            return;
        }
        this.stop();
        const url = soundUrl(sound);
        if (!url) return;
        const audio = this.#create(url);
        // Held while it plays: a player nothing refers to can be collected before it has started.
        this.#audio = audio;
        this.playing = sound;
        const finish = () => {
            if (this.#audio === audio) this.stop();
        };
        audio.addEventListener('ended', finish);
        audio.addEventListener('error', finish);
        audio.play().catch(finish);
    }

    stop(): void {
        const audio = this.#audio;
        this.#audio = undefined;
        this.playing = undefined;
        audio?.pause();
    }
}

export const soundPreview = new SoundPreview();
