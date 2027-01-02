import './runtime/isolate';
import '@clowdy/app/styles';
import '@clowdy/app/windowChrome';
import './window.css';

import { App } from '@clowdy/app/App';
import { initLocale } from '@clowdy/app/locale';
import { startComposerRing } from '@clowdy/app/stream/composerRing';
import { initTheme } from '@clowdy/app/theme';
import { installLongPressContextMenu } from '@clowdy/components/Popover';
import { mount } from '@clowdy/lib/react';
import { watchScreenKeyboard } from '@clowdy/lib/screenKeyboard';

import { bootDemo, projectsOf } from './runtime/boot';
import { watchScreen } from './runtime/clock';
import { followSite, keepFocusOutside } from './runtime/embedded';
import { followLanguage } from './runtime/languages';
import { installLinks } from './runtime/links';
import { playDemo } from './scenario/live';
import { createWorld } from './scenario/world';

keepFocusOutside();
initTheme();
startComposerRing();
installLongPressContextMenu();
watchScreenKeyboard();
installLinks();

void initLocale().then(async () => {
    await followLanguage();

    const world = createWorld();
    const demo = await bootDemo(world, new URLSearchParams(location.search).get('chat') ?? undefined);

    mount(() => <App root={demo.root} />, '#root');
    watchScreen();
    playDemo(demo);
    followSite(
        demo.root,
        projectsOf(world),
        [world.computer, ...Object.values(world.devices)].flatMap(({ data }) =>
            data.chats.map(({ id, title }) => ({ id, title }))
        )
    );
});
