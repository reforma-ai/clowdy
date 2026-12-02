import girlSighs from '../../../../../../assets/notification/girl-sighs.mp3';
import interfaceBack from '../../../../../../assets/notification/interface-back.wav';
import kotoHit from '../../../../../../assets/notification/koto-hit.mp3';
import notification1 from '../../../../../../assets/notification/notification-1.mp3';
import notification2 from '../../../../../../assets/notification/notification-2.mp3';
import notification3 from '../../../../../../assets/notification/notification-3.mp3';
import notification4 from '../../../../../../assets/notification/notification-4.mp3';
import notification5 from '../../../../../../assets/notification/notification-5.mp3';
import notification6 from '../../../../../../assets/notification/notification-6.mp3';
import notification7 from '../../../../../../assets/notification/notification-7.mp3';
import senpai from '../../../../../../assets/notification/senpai.mp3';
import waterDroplet from '../../../../../../assets/notification/water-droplet.mp3';
import wow from '../../../../../../assets/notification/wow.mp3';

const sounds: Record<string, string> = {
    'girl-sighs': girlSighs,
    'interface-back': interfaceBack,
    'koto-hit': kotoHit,
    'notification-1': notification1,
    'notification-2': notification2,
    'notification-3': notification3,
    'notification-4': notification4,
    'notification-5': notification5,
    'notification-6': notification6,
    'notification-7': notification7,
    senpai,
    'water-droplet': waterDroplet,
    wow,
};

/** The bundled file of a sound, or nothing for `none` and an id that is not one. */
export function soundUrl(sound: string): string | undefined {
    return sounds[sound];
}

/** Playing sounds stay reachable here: a player nothing refers to can be collected before it has started, and the sound then never plays. */
const playing = new Set<HTMLAudioElement>();

/** Play a selected bundled sound without interrupting the app if playback is unavailable. */
export function playSound(sound: string): void {
    const url = soundUrl(sound);
    if (!url) return;
    const audio = new Audio(url);
    const release = () => void playing.delete(audio);
    playing.add(audio);
    audio.addEventListener('ended', release);
    audio.addEventListener('error', release);
    audio.play().catch(release);
}
