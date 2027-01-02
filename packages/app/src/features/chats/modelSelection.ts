import * as m from '@clowdy/i18n/messages';
import { type AgentInfo, type AgentModel, hasModelQuota, providerQuotaWeight } from '@clowdy/protocol';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** What a chat runs on, as the picker holds it: the agent's id, a model of it and a reasoning level of that model, in the agent's own spelling. */
export interface ModelChoice {
    engine: string;
    model?: string;
    effort?: string;
    fast?: boolean;
}

/** A model the person picked, with the provider it belongs to. */
export interface RecentModel {
    engine: string;
    model: string;
}

/** What the person last picked on this machine, so a new chat starts where the last one left off. */
export interface RememberedChoice {
    /** The provider of the last pick. */
    engine?: string;
    /** The last model of each provider. */
    models: Record<string, string>;
    /** The last reasoning level of each model, under `provider/model`. */
    efforts: Record<string, string>;
    /** The last picks across providers, the latest first, for the picker's first tab. A record from before the tab has none. */
    recent?: RecentModel[];
}

/** How many models the "Recent models" tab keeps. */
const RECENT_COUNT = 5;

const STORAGE_KEY = 'clowdy:model-choice';

const levelKey = (engine: string, model: string) => `${engine}/${model}`;

/** An own entry of a stored record: a provider named `constructor` or `toString` must not find what every object inherits. */
const own = (record: Record<string, string>, key: string): string | undefined =>
    Object.hasOwn(record, key) ? record[key] : undefined;

const lastEffort = (remembered: RememberedChoice, engine: string, model: string) =>
    own(remembered.efforts, levelKey(engine, model));

const strings = (value: unknown): Record<string, string> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(
              Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          )
        : {};

/** The stored recent picks that are what we wrote: a provider and a model each, once, at most `RECENT_COUNT` of them. */
function recents(value: unknown): RecentModel[] {
    if (!Array.isArray(value)) return [];

    const found: RecentModel[] = [];

    for (const item of value) {
        if (typeof item !== 'object' || item === null) continue;

        const { engine, model } = item as Record<string, unknown>;

        if (typeof engine !== 'string' || typeof model !== 'string') continue;

        if (!found.some(other => other.engine === engine && other.model === model)) found.push({ engine, model });
    }

    return found.slice(0, RECENT_COUNT);
}

/** What was stored, or nothing remembered when there is none or it is not what we wrote. */
export function readRemembered(storage: KeyValueStorage | undefined = browserStorage()): RememberedChoice {
    const stored = readStored(storage, STORAGE_KEY);
    const record = typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};

    return {
        ...(typeof record.engine === 'string' && { engine: record.engine }),
        models: strings(record.models),
        efforts: strings(record.efforts),
        recent: recents(record.recent),
    };
}

export function writeRemembered(
    remembered: RememberedChoice,
    storage: KeyValueStorage | undefined = browserStorage()
): void {
    writeStored(storage, STORAGE_KEY, remembered);
}

/** The memory after the person picked `choice`: the provider, its model, the model's level (a model with no level keeps what it had), and the model first among the recent ones. */
export function remember(remembered: RememberedChoice, choice: ModelChoice): RememberedChoice {
    const { model, effort } = choice;
    const recent = remembered.recent ?? [];
    const models = model ? { ...remembered.models, [choice.engine]: model } : { ...remembered.models };

    if (!model) delete models[choice.engine];

    return {
        engine: choice.engine,
        models,
        efforts:
            model && effort ? { ...remembered.efforts, [levelKey(choice.engine, model)]: effort } : remembered.efforts,
        recent: model
            ? [
                  { engine: choice.engine, model },
                  ...recent.filter(other => other.engine !== choice.engine || other.model !== model),
              ].slice(0, RECENT_COUNT)
            : recent,
    };
}

/** The label of a reasoning level, from the agent's own spelling (`xhigh`, `extra-high`, `max`, `ultra`, `none`, `minimal`, anything it adds). */
export function levelLabel(level: string): string {
    const normalized = level.toLowerCase().replace(/[-_]/g, '');
    switch (normalized) {
        case 'none':
            return m.desktop_reasoning_level_none();
        case 'minimal':
            return m.desktop_reasoning_level_minimal();
        case 'low':
            return m.desktop_reasoning_level_low();
        case 'medium':
            return m.desktop_reasoning_level_medium();
        case 'high':
            return m.desktop_reasoning_level_high();
        case 'xhigh':
        case 'extrahigh':
            return m.desktop_reasoning_level_extra_high();
        case 'max':
            return m.desktop_reasoning_level_max();
        case 'ultra':
            return m.desktop_reasoning_level_ultra();
    }

    const words = level.replace(/[-_]+/g, ' ').trim();

    // A level made of separators alone has no words: it is shown as the agent spells it.
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : level;
}

/**
 * The models to offer. Claude Code lists a "Default (recommended)" row that is the model another row names too (`opus`): the pair is shown
 * once, as the first row that names that model, still the default. A default row that names nothing else (an "Auto" that picks a model for each request) stays.
 */
export function pickableModels(models: readonly AgentModel[]): AgentModel[] {
    const duplicates = new Map<AgentModel, AgentModel>();

    for (const model of models) {
        const { resolvedId } = model;

        if (!model.isDefault || !resolvedId) continue;

        // A row that is itself a duplicate is not what another one stands for: two defaults that name the same model leave one.
        const named = models.find(
            other =>
                other !== model &&
                !duplicates.has(other) &&
                (other.resolvedId === resolvedId || other.id === resolvedId)
        );

        if (named) duplicates.set(model, named);
    }

    if (duplicates.size === 0) return [...models];

    const stood = new Set(duplicates.values());

    return models.flatMap(model =>
        duplicates.has(model) ? [] : [stood.has(model) ? { ...model, isDefault: true } : model]
    );
}

/** How many models a list shows before "More models" (the agent's `featured` rows are shown whatever their number). */
const MAIN_MODEL_COUNT = 5;

/**
 * The main models of a list, for a picker that shows few: the agent's `featured` rows when it marks any (however many), else the first five
 * in the agent's own order. The model in force is always one of them: when it is not, it follows the main ones as an extra row.
 */
export function mainModels(models: readonly AgentModel[], selectedId?: string): AgentModel[] {
    const featured = models.filter(model => model.featured);
    const main = featured.length > 0 ? featured : models.slice(0, MAIN_MODEL_COUNT);
    const selected = selectedId === undefined ? undefined : models.find(model => model.id === selectedId);

    return selected && !main.includes(selected) ? [...main, selected] : main;
}

/** What `mainModels` leaves out, in the agent's order: the rows behind "More models". */
export function moreModels(models: readonly AgentModel[], selectedId?: string): AgentModel[] {
    const shown = new Set(mainModels(models, selectedId));

    return models.filter(model => !shown.has(model));
}

/**
 * The row of `pickableModels(models)` that stands for the model `id`. Claude's hidden `default` row is the model another row (`opus`) names
 * too, and is left out of the list: its id finds that row, so a chat that holds `default` has `opus` checked. Nothing for an id the agent
 * does not list.
 */
export function modelRow(models: readonly AgentModel[], id: string): AgentModel | undefined {
    const rows = pickableModels(models);
    const row = rows.find(candidate => candidate.id === id);

    if (row) return row;

    const resolved = models.find(candidate => candidate.id === id)?.resolvedId ?? id;

    return resolved
        ? rows.find(candidate => candidate.id === resolved || candidate.resolvedId === resolved)
        : undefined;
}

/** The model a new chat starts on when nothing was picked: the one the agent marks as its default, else the first. */
export function defaultModel(models: readonly AgentModel[]): AgentModel | undefined {
    return models.find(model => model.isDefault) ?? models[0];
}

/** The level a model starts on: the one it names, else `high` when it has it, else the middle one. */
export function defaultEffort(model: AgentModel): string | undefined {
    const levels = model.efforts ?? [];

    if (model.defaultEffort && levels.includes(model.defaultEffort)) return model.defaultEffort;

    return levels.includes('high') ? 'high' : levels[Math.floor(levels.length / 2)];
}

/** `effort` when the model offers it, else the model's own default; nothing for a model with no levels. */
export function legalEffort(model: AgentModel, effort: string | undefined): string | undefined {
    return effort !== undefined && (model.efforts ?? []).includes(effort) ? effort : defaultEffort(model);
}

/**
 * What the picker holds after the person picked `model` of `engine`: the level they last used on it, else the one they had if the model
 * offers it, else the model's own default. A model with no levels has none.
 */
export function choiceForModel(
    engine: string,
    model: AgentModel,
    current: string | undefined,
    remembered: RememberedChoice
): ModelChoice {
    const levels = model.efforts ?? [];
    const effort = legalEffort(
        model,
        [lastEffort(remembered, engine, model.id), current].find(level => level !== undefined && levels.includes(level))
    );

    return { engine, model: model.id, ...(effort && { effort }) };
}

/**
 * Where a new chat starts, given the models of its provider: the model the person last used there if the agent still offers it, else the
 * agent's default, with the level of `choiceForModel`. With no list to choose from (still loading, or the agent cannot list) the memory is returned as it is.
 */
export function startingChoice(
    engine: string,
    models: readonly AgentModel[],
    remembered: RememberedChoice
): ModelChoice {
    const list = pickableModels(models);
    const last = own(remembered.models, engine);
    const model = list.find(candidate => candidate.id === last) ?? defaultModel(list);

    if (!model) {
        const effort = last && lastEffort(remembered, engine, last);

        return { engine, ...(last && { model: last }), ...(effort && { effort }) };
    }

    return choiceForModel(engine, model, undefined, remembered);
}

/** The provider a new chat starts on: the preferred provider if it can be used, else the one last picked if it still can, else the first that can. */
export function startingEngine(
    usable: readonly string[],
    remembered: RememberedChoice,
    preferred?: string
): string | undefined {
    if (preferred && usable.includes(preferred)) return preferred;

    return remembered.engine && usable.includes(remembered.engine) ? remembered.engine : usable[0];
}

/** Prefer the best measured quota for each provider's starting model, then a provider without a reading. */
export function balancedEngine(
    providers: readonly Pick<AgentInfo, 'id' | 'usage'>[],
    remembered: RememberedChoice,
    modelsOf: (engine: string) => readonly AgentModel[]
): string | undefined {
    const now = Date.now();
    let best: { engine: string; weight: number } | undefined;
    const unmeasured: string[] = [];

    for (const agent of providers) {
        const { id } = agent;
        const needsModel = hasModelQuota(agent, now);
        const models = needsModel ? modelsOf(id) : [];
        const model = models.length > 0 ? startingChoice(id, models, remembered).model : undefined;
        const quotaModel = model && (modelRow(models, model)?.resolvedId ?? model);
        const weight = providerQuotaWeight(agent, quotaModel, undefined, undefined, now);
        if (weight === undefined || (needsModel && !model && weight > 0)) unmeasured.push(id);
        else if (
            weight > 0 &&
            (!best || weight > best.weight || (weight === best.weight && id === remembered.engine))
        ) {
            best = { engine: id, weight };
        }
    }

    return best?.engine ?? startingEngine(unmeasured, remembered);
}
