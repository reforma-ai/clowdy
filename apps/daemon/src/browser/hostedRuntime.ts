import type { BrowserBroker, BrowserOwner } from './broker';
import type { HostedBrowser } from './hosted';
import type { HostedAdmissionRuntime, HostedAdmissionTarget } from './hostedAdmission';
import type { HostedExecution, HostedExecutions } from './hostedExecution';
import type { HostedBrowserTargets } from './hostedTargets';

/** Server-held authority, independent of panel visibility or its viewer connection. */
export interface HostedSelectedTarget {
    sessionId: string;
    tabId: string;
    url: string;
    generation: string;
    lifetime: AbortSignal;
    /** Throws on authoritative rotation; passive deselection or viewer detach leaves a grant intact. */
    assertCurrent(): void;
    /** Pending adoption must still name the explicitly selected reference. */
    assertSelected?(): void;
}
export interface HostedRuntimeOptions {
    executions: Pick<HostedExecutions, 'daemonId' | 'read' | 'assertCurrent'> &
        Partial<Pick<HostedExecutions, 'hostedRequired' | 'verify'>>;
    hosted: Pick<HostedBrowser, 'inspectAgentTarget' | 'createAgent' | 'attachAgent'>;
    broker: BrowserBroker;
    /** Selects the captured routed controller in the browser broker before native open. */
    activateRoutedController?: (execution: HostedExecution, signal: AbortSignal) => void | Promise<void>;
    /** Optional scoped presentation integration; authority remains injected and disabled by default. */
    targets?: Pick<HostedBrowserTargets, 'presentation' | 'resolveSelected' | 'recordRun'>;
    /** Trusted resolver must verify principal, enrollment, device, project, place and execution.
     * Metadata inspection alone proves none of these; no agent-supplied selector is accepted. */
    resolveSelected?: (execution: HostedExecution, signal: AbortSignal) => Promise<HostedSelectedTarget | undefined>;
}

/** Optional composition only: installing execution capture does not enable a browser provider. */
export function createHostedAdmissionRuntime(options: HostedRuntimeOptions): HostedAdmissionRuntime {
    const { executions, hosted, broker, targets } = options;
    const resolveSelected = options.resolveSelected ?? targets?.resolveSelected.bind(targets);
    const chosen = new Set<string>();
    const key = (owner: BrowserOwner) => JSON.stringify([owner.runId, owner.chatId]);
    const executionFor = (owner: BrowserOwner) => {
        const execution = executions.read(owner);
        if (execution) chosen.add(key(owner));
        else if (chosen.has(key(owner)) || executions.hostedRequired?.(owner))
            throw new Error('Browser execution is unavailable');
        return execution;
    };
    return {
        daemonId: executions.daemonId,
        currentExecution: owner => executionFor(owner)?.executionId,
        async select(owner, intent, signal) {
            owner = { ...owner };
            intent = { ...intent };
            signal.throwIfAborted();
            const execution = executionFor(owner);
            if (!execution) return { kind: 'native' };
            const checkExecution = async (currentSignal: AbortSignal) => {
                executions.assertCurrent(execution, currentSignal);
                await executions.verify?.(execution, currentSignal);
                executions.assertCurrent(execution, currentSignal);
            };
            await checkExecution(signal);
            if (execution.routedController) {
                if (!options.activateRoutedController) throw new Error('Browser controller is unavailable');
                await options.activateRoutedController(execution, signal);
                executions.assertCurrent(execution, signal);
                return { kind: 'routed', check: checkExecution };
            }
            let selected: HostedSelectedTarget | undefined;
            if (intent.kind === 'attach-selected') {
                const value = await resolveSelected?.(execution, signal);
                executions.assertCurrent(execution, signal);
                if (
                    !value?.sessionId ||
                    !value.tabId ||
                    !value.url ||
                    !value.generation ||
                    !value.lifetime ||
                    typeof value.assertCurrent !== 'function'
                )
                    throw new Error('Browser selected target is unavailable');
                const validate = value.assertCurrent.bind(value);
                selected = Object.freeze({
                    sessionId: value.sessionId,
                    tabId: value.tabId,
                    url: value.url,
                    generation: value.generation,
                    lifetime: value.lifetime,
                    assertCurrent: validate,
                    assertSelected: value.assertSelected?.bind(value),
                });
            }
            const lifetime = selected ? AbortSignal.any([execution.lifetime, selected.lifetime]) : execution.lifetime;
            const assert = () => {
                executions.assertCurrent(execution, lifetime);
                selected?.assertCurrent();
                lifetime.throwIfAborted();
            };
            let attached: { sessionId: string; tabId: string; url: string } | undefined;
            const check = async (currentSignal: AbortSignal) => {
                currentSignal.throwIfAborted();
                assert();
                await executions.verify?.(execution, currentSignal);
                assert();
                if (!attached) selected?.assertSelected?.();
                const expected = attached ?? selected;
                if (expected) {
                    const live = await hosted.inspectAgentTarget(
                        execution.actor,
                        execution.projectId,
                        expected.sessionId,
                        currentSignal
                    );
                    assert();
                    if (!attached) selected?.assertSelected?.();
                    currentSignal.throwIfAborted();
                    if (
                        live.sessionId !== expected.sessionId ||
                        live.tabId !== expected.tabId ||
                        (!attached && live.url !== expected.url)
                    )
                        throw new Error('Browser selected target changed');
                }
            };
            await check(signal);
            return {
                kind: 'hosted',
                source: 'worker',
                executionId: execution.executionId,
                authorityGeneration: JSON.stringify([
                    execution.executionId,
                    execution.enrollmentId,
                    selected?.generation,
                ]),
                owner: { ...execution.owner },
                projectId: execution.projectId,
                actor: execution.actor,
                daemonId: execution.daemonId,
                place: { ...execution.place },
                enrollmentId: execution.enrollmentId,
                lifetime,
                ...(selected && { sessionId: selected.sessionId, tabId: selected.tabId, url: selected.url }),
                checkAuthority: check,
                open: async (opening, currentSignal) => {
                    if (
                        opening.kind !== intent.kind ||
                        (opening.kind === 'create' && intent.kind === 'create' && opening.url !== intent.url)
                    )
                        throw new Error('Browser admission changed');
                    await check(currentSignal);
                    currentSignal.throwIfAborted();
                    assert();
                    const presentation = !selected ? await targets?.presentation(execution, currentSignal) : undefined;
                    const grant = await (selected
                        ? hosted.attachAgent(
                              execution.actor,
                              execution.projectId,
                              selected.sessionId,
                              broker,
                              execution.owner,
                              lifetime,
                              { operationSignal: currentSignal, allowNavigation: true, assertCurrent: assert }
                          )
                        : hosted.createAgent(
                              execution.actor,
                              execution.projectId,
                              intent.kind === 'create' ? intent.url : '',
                              broker,
                              execution.owner,
                              lifetime,
                              currentSignal,
                              assert,
                              presentation
                          )
                    ).catch(error => {
                        presentation?.closed?.();
                        throw error;
                    });
                    try {
                        currentSignal.throwIfAborted();
                        assert();
                        selected?.assertSelected?.();
                        const sessionId = selected?.sessionId ?? ('sessionId' in grant ? grant.sessionId : undefined);
                        if (typeof sessionId !== 'string' || !grant.result.tabId)
                            throw new Error('Browser target is unavailable');
                        attached = { sessionId, tabId: grant.result.tabId, url: grant.result.url };
                        if (selected && (attached.tabId !== selected.tabId || attached.url !== selected.url))
                            throw new Error('Browser selected target changed');
                        await check(currentSignal);
                        selected?.assertSelected?.();
                        targets?.recordRun(execution, attached, presentation);
                        return grant;
                    } catch (error) {
                        grant.release();
                        presentation?.closed?.();
                        if ('dispose' in grant && typeof grant.dispose === 'function') await grant.dispose();
                        throw error;
                    }
                },
            } satisfies HostedAdmissionTarget;
        },
    };
}
