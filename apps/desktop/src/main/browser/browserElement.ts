import { BROWSER_ERROR } from '@clowdy/protocol';

import type { BrowserSnapshot } from '@clowdy/lib/browserObservation';
import type { WebContents } from 'electron';

type Point = { x: number; y: number };

interface ElementLease {
    snapshot: BrowserSnapshot;
    userSerial: number;
    contents: WebContents;
    objects?: { group: string; sessions: Set<string | undefined> };
}

export function visiblePoint(
    quad: number[],
    viewport: { clientWidth: number; clientHeight: number },
    ref: number
): Point {
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const left = Math.max(0, Math.min(...xs));
    const right = Math.min(viewport.clientWidth, Math.max(...xs));
    const top = Math.max(0, Math.min(...ys));
    const bottom = Math.min(viewport.clientHeight, Math.max(...ys));
    if (left >= right || top >= bottom) throw new Error(BROWSER_ERROR.offscreenRef(ref));
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

export async function resolveBrowserElement(
    lease: ElementLease,
    ref: number,
    check: () => void,
    options: { scroll?: boolean } = {}
): Promise<{ objectId: string; session?: string; point: Point }> {
    const issued = lease.snapshot.resolve(ref);
    const serial = lease.userSerial;
    if (!issued) throw new Error(BROWSER_ERROR.missingRef(ref));
    if (issued.generation !== lease.snapshot.generation) throw new Error(BROWSER_ERROR.staleRef(ref));
    const guard = () => {
        check();
        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
        if (issued.generation !== lease.snapshot.generation) throw new Error(BROWSER_ERROR.staleRef(ref));
    };
    const send = (method: string, params: object) =>
        lease.contents.debugger.sendCommand(method, params, issued.session);
    let objectId: string;
    try {
        lease.objects!.sessions.add(issued.session);
        objectId = (
            await send('DOM.resolveNode', {
                backendNodeId: issued.backendNodeId,
                objectGroup: lease.objects!.group,
            })
        ).object.objectId;
    } catch {
        throw new Error(BROWSER_ERROR.staleRef(ref));
    }
    guard();
    const state = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
            const style = getComputedStyle(this);
            const rect = this.getBoundingClientRect();
            let opaque = true;
            let disabled = this.matches(':disabled');
            for (let node = this; node; node = node.parentElement || node.getRootNode().host) {
                if (Number(getComputedStyle(node).opacity) === 0) opaque = false;
                if (node.getAttribute('aria-disabled') === 'true') disabled = true;
            }
            return {connected: this.isConnected, disabled,
                visible: opaque && style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0};
        }`,
        returnByValue: true,
    });
    guard();
    if (!state.result?.value?.connected) throw new Error(BROWSER_ERROR.staleRef(ref));
    if (state.result.value.disabled) throw new Error(BROWSER_ERROR.disabledRef(ref));
    if (!state.result.value.visible) throw new Error(BROWSER_ERROR.hiddenRef(ref));
    if (options.scroll !== false) {
        try {
            await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: issued.backendNodeId });
        } catch {
            guard();
            throw new Error(BROWSER_ERROR.offscreenRef(ref));
        }
    }
    guard();
    const box = await send('DOM.getBoxModel', { backendNodeId: issued.backendNodeId });
    guard();
    const metrics = await send('Page.getLayoutMetrics', {});
    guard();
    const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
    const point = visiblePoint(box.model.content, viewport, ref);
    let hit: { backendNodeId: number } | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            hit = await send('DOM.getNodeForLocation', {
                x: Math.floor(point.x + (viewport.pageX ?? 0)),
                y: Math.floor(point.y + (viewport.pageY ?? 0)),
            });
            break;
        } catch {
            guard();
            if (attempt === 2) throw new Error(BROWSER_ERROR.offscreenRef(ref));
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }
    guard();
    if (!hit) throw new Error(BROWSER_ERROR.offscreenRef(ref));
    if (hit.backendNodeId !== issued.backendNodeId) {
        const hitObject = await send('DOM.resolveNode', {
            backendNodeId: hit.backendNodeId,
            objectGroup: lease.objects!.group,
        });
        let contains: boolean;
        try {
            const comparison = await send('Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: `function(hit) { for (let node = hit; node; node = node.parentNode || node.host) if (node === this) return true; return false; }`,
                arguments: [{ objectId: hitObject.object.objectId }],
                returnByValue: true,
            });
            contains = comparison.result?.value === true;
        } catch (error) {
            guard();
            if (!(error instanceof Error) || !error.message.includes('same JavaScript world')) throw error;
            // A hit in a different frame cannot be a DOM descendant of this target.
            contains = false;
        }
        guard();
        if (!contains) {
            const description = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId });
            guard();
            const blocker =
                lease.snapshot.describe(hit.backendNodeId, issued.session) ?? description.node.nodeName.toLowerCase();
            throw new Error(BROWSER_ERROR.coveredRef(ref, blocker));
        }
    }
    if (issued.session) {
        const frameId = lease.snapshot.frameForSession(issued.session);
        if (!frameId) throw new Error(BROWSER_ERROR.staleRef(ref));
        const rootSend = (method: string, params: object) => lease.contents.debugger.sendCommand(method, params);
        const owner = await rootSend('DOM.getFrameOwner', { frameId });
        guard();
        if (options.scroll !== false) {
            await rootSend('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId });
            guard();
        }
        const frameBox = await rootSend('DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
        guard();
        point.x += frameBox.model.content[0];
        point.y += frameBox.model.content[1];
        const rootMetrics = await rootSend('Page.getLayoutMetrics', {});
        guard();
        const rootViewport = rootMetrics.cssVisualViewport ?? rootMetrics.visualViewport;
        if (point.x < 0 || point.y < 0 || point.x >= rootViewport.clientWidth || point.y >= rootViewport.clientHeight)
            throw new Error(BROWSER_ERROR.offscreenRef(ref));
        const rootHit = await rootSend('DOM.getNodeForLocation', {
            x: Math.floor(point.x + (rootViewport.pageX ?? 0)),
            y: Math.floor(point.y + (rootViewport.pageY ?? 0)),
        });
        guard();
        if (rootHit.backendNodeId !== owner.backendNodeId && rootHit.frameId !== frameId) {
            const description = await rootSend('DOM.describeNode', { backendNodeId: rootHit.backendNodeId });
            guard();
            const blocker = lease.snapshot.describe(rootHit.backendNodeId) ?? description.node.nodeName.toLowerCase();
            throw new Error(BROWSER_ERROR.coveredRef(ref, blocker));
        }
    }
    return { objectId, session: issued.session, point };
}
