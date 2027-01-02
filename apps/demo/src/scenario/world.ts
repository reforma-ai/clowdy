import { COMPUTER_AGENTS, MINI_AGENTS, MODELS, SERVER_AGENTS } from './agents';
import { DeviceBuilder } from './build';
import { CLOUD, LINKS, MINI, SERVER, START } from './cloud';
import { addOrbit, addOrbitMini, addOrbitServer } from './orbit';
import { addReforma } from './reforma';
import { addPersonal, addStorefront, addTidepool } from './spaces';

import type { DemoWorld } from '../runtime/boot';

/** The whole scenario. The state map is in `apps/demo/README.md`. */
export function createWorld(): DemoWorld {
    const computer = new DeviceBuilder('/Users/alex', COMPUTER_AGENTS, MODELS);
    const server = new DeviceBuilder('/home/deploy', SERVER_AGENTS, MODELS);
    const mini = new DeviceBuilder('/Users/build', MINI_AGENTS, MODELS);

    addPersonal(computer);
    addOrbit(computer, LINKS.orbit);
    addStorefront(computer, LINKS.store);
    addTidepool(computer, LINKS.tidepool);
    addReforma(computer, LINKS.reforma);
    addOrbitServer(server, LINKS.orbit);
    addOrbitMini(mini, LINKS.orbit);

    return {
        cloud: CLOUD,
        computer: computer.finish(),
        devices: { [SERVER]: server.finish(), [MINI]: mini.finish() },
        start: START,
    };
}
