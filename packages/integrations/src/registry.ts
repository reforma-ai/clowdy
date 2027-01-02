import type { IntegrationDescription, IntegrationText } from '@clowdy/protocol';
import type { IntegrationModule } from './module';

const ID = /^[a-z][a-z0-9_]{0,39}$/;
const LANGUAGES: readonly (keyof IntegrationText)[] = ['en', 'es', 'ru'];

/** The modules by their ID. A description that is not whole is a mistake in the build, so it throws at the start and not with the first event. */
export function integrationRegistry(modules: readonly IntegrationModule[]): ReadonlyMap<string, IntegrationModule> {
    const registry = new Map<string, IntegrationModule>();
    for (const module of modules) {
        assertWhole(module.description);
        const { connect, verify, signIn, shared, description } = module;
        const isWalked = Boolean(signIn && shared && description.signIn);
        if (isWalked ? connect || verify : !connect || !verify || signIn || shared || description.signIn)
            throw new Error(
                `${description.id} has to have either its own address and fields, or a sign-in and a shared address`
            );
        if (registry.has(module.description.id))
            throw new Error(`Two integrations are called ${module.description.id}`);
        registry.set(module.description.id, module);
    }
    return registry;
}

function assertWhole({ id, name, fields, triggers }: IntegrationDescription): void {
    const named = (where: string, all: readonly { id: string; label: IntegrationText }[]) => {
        for (const [index, each] of all.entries()) {
            if (!ID.test(each.id)) throw new Error(`${where}: "${each.id}" is not a valid ID`);
            if (all.findIndex(other => other.id === each.id) !== index)
                throw new Error(`${where}: "${each.id}" is there twice`);
            if (LANGUAGES.some(language => !each.label[language]?.trim()))
                throw new Error(`${where}: "${each.id}" has no label in every language`);
        }
    };
    if (!ID.test(id) || !name.trim()) throw new Error(`"${id}" is not a valid integration`);
    named(`The fields of ${id}`, fields);
    named(`The triggers of ${id}`, triggers);
    for (const trigger of triggers) named(`The conditions of ${id} ${trigger.id}`, trigger.conditions);
}
