/** The sample page: the sections of the story as a list, where the chosen one is open and the demo shows its state. */

import { type Beat, type Section, STORY } from './story';

import type { ClowdyDemo } from '../embed/clowdy-demo';

const demo = document.querySelector<ClowdyDemo>('clowdy-demo')!;
const list = document.querySelector<HTMLElement>('[data-story]')!;
const scenes: HTMLButtonElement[] = [];

/** A state that is not in the demo leaves it as it is. */
function play({ scene }: Beat, button: HTMLButtonElement): void {
    for (const other of scenes) other.setAttribute('aria-pressed', String(scene !== undefined && other === button));
    if (!scene) return;

    const { chat, ...view } = scene;

    demo.show(chat, view);
}

function sceneButton(beat: Beat): HTMLButtonElement {
    const button = document.createElement('button');

    button.type = 'button';
    button.textContent = beat.label;
    if (beat.scene) {
        button.setAttribute('aria-pressed', 'false');
        button.addEventListener('click', () => play(beat, button));
        scenes.push(button);
    } else {
        // For whoever reads the draft: the text is there, and the demo has nothing to show for it.
        button.disabled = true;
        button.append(Object.assign(document.createElement('small'), { textContent: 'To build' }));
    }

    return button;
}

/** One `<details>` of the group that `name` makes: opening it closes the others. */
function section({ id, name, title, text, beats }: Section, index: number): HTMLDetailsElement {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const heading = document.createElement('h2');
    const paragraph = document.createElement('p');
    const row = document.createElement('div');
    const buttons = beats.map(sceneButton);

    details.name = 'story';
    details.dataset.section = id;
    details.open = index === 0;
    summary.textContent = name;
    heading.textContent = title;
    paragraph.textContent = text;
    row.append(...buttons);
    details.append(summary, heading, paragraph, row);
    summary.addEventListener('click', event => {
        // The open section stays open, and starts again from its first state.
        if (details.open) event.preventDefault();
        if (beats[0]) play(beats[0], buttons[0]!);
    });

    return details;
}

list.append(...STORY.map(section));
scenes[0]?.setAttribute('aria-pressed', 'true');
