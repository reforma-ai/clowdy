import { MAX_BROWSER_RESULT_TEXT_CHARS } from '@clowdy/protocol';

type Command = (method: string, params?: object, session?: string) => Promise<any>;
type Mode = 'viewport' | 'full' | 'interactive';
type Line = { ref: number; text: string; depth: number; role: string; name: string; value: string };
type AX = {
    nodeId: string;
    backendDOMNodeId?: number;
    role?: { value?: string };
    name?: { value?: string };
    value?: { value?: unknown };
    properties?: Array<{ name: string; value: { value?: any } }>;
    childIds?: string[];
    ignored?: boolean;
};
type TextBox = { bounds: number[]; start: number; length: number; text: string };
type Geometry = { bounds?: number[]; clickable: boolean; password: boolean; boxes?: TextBox[] };

const interactive = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'switch',
    'combobox',
    'listbox',
    'option',
    'slider',
    'spinbutton',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'tab',
    'treeitem',
]);
const flattened = new Set([
    'none',
    'generic',
    'RootWebArea',
    'WebArea',
    'paragraph',
    'list',
    'listitem',
    'section',
    'banner',
    'main',
    'navigation',
    'search',
    'form',
    'region',
    'complementary',
    'contentinfo',
]);
const ignored = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
const quote = (value: string) => JSON.stringify(value.replace(/\s+/g, ' ').trim());
const linkDestination = (target: URL, page: URL): string => {
    if (target.username || target.password) {
        const redacted = new URL(target.href);
        redacted.username = '';
        redacted.password = '';
        return `${redacted.href} [credentials redacted]`;
    }
    if (target.origin !== 'null' && target.origin === page.origin)
        return `${target.pathname}${target.search}${target.hash}`;
    return target.href;
};
const linkValue = (value: string) => (/\s/.test(value) ? JSON.stringify(value) : value);
const containsDescription = (label: string, description: string) => {
    const name = label.replace(/\s+/g, ' ').trim();
    const part = description.replace(/\s+/g, ' ').trim();
    if (!part) return false;
    const word = (char: string | undefined) => !!char && /[\p{L}\p{N}]/u.test(char);
    let index = name.indexOf(part);
    while (index >= 0) {
        if (
            !(word(part[0]) && word(name[index - 1])) &&
            !(word(part[part.length - 1]) && word(name[index + part.length]))
        )
            return true;
        index = name.indexOf(part, index + 1);
    }
    return false;
};

/** State belongs to the tab, not to an individual control lease. */
export class BrowserSnapshot {
    generation = 0;
    #next = 1;
    #refs = new Map<string, number>();
    #issued = new Map<number, { generation: number; backendNodeId: number; session?: string }>();
    #previous?: Line[];
    #lines: Line[] = [];
    #sessions = new Map<string, string>();
    #sessionTargets = new Map<string, string>();
    #attachment = 0;

    navigation(): void {
        this.generation++;
        this.#refs.clear();
        this.#previous = undefined;
        this.#lines = [];
        this.#sessions.clear();
    }

    detached(): void {
        this.#attachment++;
        this.#sessions.clear();
        for (const issued of this.#issued.values()) {
            if (issued.session && issued.generation === this.generation) issued.generation = -1;
        }
    }

    resetBaseline(): void {
        this.#previous = undefined;
    }

    resolve(ref: number): { generation: number; backendNodeId: number; session?: string } | undefined {
        return this.#issued.get(ref);
    }

    frameForSession(session: string): string | undefined {
        return this.#sessionTargets.get(session);
    }

    describe(backendNodeId: number, session?: string): string | undefined {
        const key = `${session ? (this.#sessionTargets.get(session) ?? session) : 'main'}:${backendNodeId}`;
        const ref = this.#refs.get(key);
        const issued = ref === undefined ? undefined : this.#issued.get(ref);
        if (!issued || issued.generation !== this.generation || issued.session !== session) return undefined;
        const line = this.#lines.find(item => item.ref === ref);
        return line ? `${line.ref} ${line.role}${line.name ? ` ${quote(line.name)}` : ''}` : undefined;
    }

    #ref(backendNodeId: number, session: string | undefined, generation: number, attachment: number): number {
        if (generation !== this.generation || attachment !== this.#attachment)
            throw new Error('Page changed while reading');
        const key = `${session ? (this.#sessionTargets.get(session) ?? session) : 'main'}:${backendNodeId}`;
        let ref = this.#refs.get(key);
        if (ref === undefined) {
            ref = this.#next++;
            this.#refs.set(key, ref);
            this.#issued.set(ref, { generation: this.generation, backendNodeId, ...(session && { session }) });
        }
        this.#issued.set(ref, { generation: this.generation, backendNodeId, ...(session && { session }) });
        return ref;
    }

    async observe(send: Command, title: string, url: string, mode: Mode = 'viewport', full = false): Promise<string> {
        const generation = this.generation;
        const attachment = this.#attachment;
        const metrics = await send('Page.getLayoutMetrics');
        const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
        const size = await send('Runtime.evaluate', {
            expression: '({dpr:devicePixelRatio, x:scrollX, y:scrollY})',
            returnByValue: true,
        });
        const { dpr = 1, x = 0, y = 0 } = size.result?.value ?? {};
        const all: Line[] = [];
        const searchable: Line[] = [];
        let focused: Line | undefined;
        let total = 0;
        const visited = new Set<string>();
        const load = async (
            frame?: string,
            session?: string,
            parentDepth = 0,
            offsetX = 0,
            offsetY = 0,
            clip = { left: x, top: y, right: x + viewport.clientWidth, bottom: y + viewport.clientHeight }
        ): Promise<void> => {
            const frameKey = `${session ?? 'main'}:${frame ?? 'root'}`;
            if (visited.has(frameKey)) return;
            visited.add(frameKey);
            const [treeResult, snapshotResult] = await Promise.allSettled([
                send('Accessibility.getFullAXTree', frame ? { frameId: frame } : {}, session),
                send('DOMSnapshot.captureSnapshot', { computedStyles: [], includeDOMRects: true }, session),
            ]);
            if (generation !== this.generation || attachment !== this.#attachment)
                throw new Error('Page changed while reading');
            if (treeResult.status === 'rejected') {
                if (!frame) throw treeResult.reason;
                await send('Target.getTargets');
                let childSession = this.#sessions.get(frame);
                if (!childSession) {
                    childSession = (await send('Target.attachToTarget', { targetId: frame, flatten: true })).sessionId;
                    if (generation !== this.generation || attachment !== this.#attachment)
                        throw new Error('Page changed while reading');
                    this.#sessions.set(frame, childSession!);
                    this.#sessionTargets.set(childSession!, frame);
                }
                await load(undefined, childSession, parentDepth, offsetX, offsetY, clip);
                return;
            }
            if (snapshotResult.status === 'rejected') throw snapshotResult.reason;
            const tree = treeResult.value;
            const snapshot = snapshotResult.value;
            if (frame || session) {
                const document = frame
                    ? snapshot.documents?.find((doc: any) => snapshot.strings[doc.frameId] === frame)
                    : snapshot.documents?.[0];
                offsetX -= (document?.scrollOffsetX ?? 0) / dpr;
                offsetY -= (document?.scrollOffsetY ?? 0) / dpr;
            }
            const geometry = new Map<number, Geometry>();
            for (const doc of snapshot.documents ?? []) {
                const nodes = doc.nodes;
                const bounds = new Map<number, number[]>();
                for (let i = 0; i < (doc.layout?.nodeIndex?.length ?? 0); i++)
                    bounds.set(doc.layout.nodeIndex[i], doc.layout.bounds[i]);
                const clickable = new Set<number>(nodes.isClickable?.index ?? []);
                const textBoxes = new Map<number, TextBox[]>();
                for (let i = 0; i < (doc.textBoxes?.layoutIndex?.length ?? 0); i++) {
                    const index = doc.textBoxes.layoutIndex[i];
                    const nodeIndex = doc.layout.nodeIndex[index];
                    const text = snapshot.strings[doc.layout.text[index]];
                    if (typeof text !== 'string') continue;
                    const boxes = textBoxes.get(nodeIndex) ?? [];
                    boxes.push({
                        bounds: doc.textBoxes.bounds[i],
                        start: doc.textBoxes.start[i],
                        length: doc.textBoxes.length[i],
                        text,
                    });
                    textBoxes.set(nodeIndex, boxes);
                }
                for (let i = 0; i < nodes.backendNodeId.length; i++) {
                    const attrs: number[] = nodes.attributes?.[i] ?? [];
                    let password = false;
                    for (let j = 0; j < attrs.length; j += 2)
                        if (
                            snapshot.strings[attrs[j]]?.toLowerCase() === 'type' &&
                            snapshot.strings[attrs[j + 1]]?.toLowerCase() === 'password'
                        )
                            password = true;
                    geometry.set(nodes.backendNodeId[i], {
                        bounds: bounds.get(i),
                        clickable: clickable.has(i),
                        password,
                        boxes: textBoxes.get(i),
                    });
                }
            }
            const inView = (b?: number[]) =>
                !!b &&
                clip.right > clip.left &&
                clip.bottom > clip.top &&
                b[0] / dpr + offsetX + b[2] / dpr > clip.left &&
                b[1] / dpr + offsetY + b[3] / dpr > clip.top &&
                b[0] / dpr + offsetX < clip.right &&
                b[1] / dpr + offsetY < clip.bottom;
            const nodes: AX[] = tree.nodes ?? [];
            const byId = new Map(nodes.map(node => [node.nodeId, node]));
            const children = new Set(nodes.flatMap(node => node.childIds ?? []));
            const walk = async (
                node: AX,
                depth: number,
                suppressText: boolean,
                ancestorBounds?: number[],
                interactiveNames: string[] = []
            ): Promise<void> => {
                const role = node.role?.value ?? '';
                let name = String(node.name?.value ?? '');
                const geo = node.backendDOMNodeId === undefined ? undefined : geometry.get(node.backendDOMNodeId);
                const properties = new Map(
                    (node.properties ?? []).map(property => [property.name, property.value?.value])
                );
                if (mode !== 'interactive' && (role === 'paragraph' || role === 'listitem') && node.backendDOMNodeId) {
                    const pieces: string[] = [];
                    const visiblePieces: string[] = [];
                    const links: Line[] = [];
                    const collect = (item: AX): boolean => {
                        const itemRole = item.role?.value ?? '';
                        if (
                            item.backendDOMNodeId &&
                            geometry.get(item.backendDOMNodeId)?.clickable &&
                            itemRole !== 'link'
                        )
                            return false;
                        if (itemRole === 'link' && item.backendDOMNodeId) {
                            const ref = this.#ref(item.backendDOMNodeId, session, generation, attachment);
                            const name = item.name?.value ?? '';
                            const destination = item.properties?.find(property => property.name === 'url')?.value
                                ?.value;
                            let value = '';
                            if (destination) {
                                try {
                                    const target = new URL(destination, url);
                                    value = linkDestination(target, new URL(url));
                                } catch {
                                    /* Invalid link destination */
                                }
                            }
                            const piece = `[${ref} ${name}]${value ? `(${value})` : ''}`;
                            pieces.push(piece);
                            const linkGeometry = geometry.get(item.backendDOMNodeId);
                            if (mode !== 'viewport' || (linkGeometry && inView(linkGeometry.bounds)))
                                visiblePieces.push(piece);
                            else if (!linkGeometry) visiblePieces.push(`[${ref} ${name}]`);
                            links.push({
                                ref,
                                text: `${ref} link ${quote(name)}${value ? ` Value: ${linkValue(value)}` : ''}`,
                                depth,
                                role: 'link',
                                name,
                                value,
                            });
                            return true;
                        }
                        if (itemRole === 'StaticText') {
                            const text = item.name?.value ?? '';
                            pieces.push(text);
                            const boxes =
                                item.backendDOMNodeId === undefined
                                    ? undefined
                                    : geometry.get(item.backendDOMNodeId)?.boxes;
                            if (mode !== 'viewport' || !boxes?.length || boxes.some(box => box.text !== text)) {
                                visiblePieces.push(text);
                            } else {
                                const visible = boxes.filter(box => inView(box.bounds));
                                if (visible.length) {
                                    const start = Math.min(...visible.map(box => box.start));
                                    const end = Math.max(...visible.map(box => box.start + box.length));
                                    visiblePieces.push(text.slice(start, end));
                                }
                            }
                            return true;
                        }
                        if (
                            ![
                                'paragraph',
                                'listitem',
                                'generic',
                                'none',
                                'LineBreak',
                                'InlineTextBox',
                                'superscript',
                                'subscript',
                                'code',
                                'emphasis',
                                'strong',
                            ].includes(itemRole)
                        )
                            return false;
                        if (itemRole === 'LineBreak') {
                            pieces.push(' ');
                            visiblePieces.push(' ');
                        }
                        return (item.childIds ?? []).every(id => {
                            const child = byId.get(id);
                            return !child || collect(child);
                        });
                    };
                    if (collect(node) && pieces.length) {
                        const ref = this.#ref(node.backendDOMNodeId, session, generation, attachment);
                        const fullText = pieces.join('').replace(/\s+/g, ' ').trim();
                        const text = (mode === 'viewport' ? visiblePieces : pieces)
                            .join('')
                            .replace(/\s+/g, ' ')
                            .trim();
                        const b = geo ? geo.bounds : ancestorBounds;
                        const visible =
                            !!b &&
                            clip.right > clip.left &&
                            clip.bottom > clip.top &&
                            b[0] / dpr + offsetX + b[2] / dpr > clip.left &&
                            b[1] / dpr + offsetY + b[3] / dpr > clip.top &&
                            b[0] / dpr + offsetX < clip.right &&
                            b[1] / dpr + offsetY < clip.bottom;
                        total++;
                        searchable.push(...links);
                        const line: Line = {
                            ref,
                            text: `${ref} text ${quote(text)}`,
                            depth,
                            role: 'text',
                            name: text,
                            value: '',
                        };
                        searchable.push({ ...line, text: `${ref} text ${quote(fullText)}`, name: fullText });
                        if ((mode !== 'viewport' || visible) && text) all.push(line);
                        return;
                    }
                }
                let outputRole = role === 'StaticText' ? 'text' : role;
                if ((role === 'generic' || role === 'none') && geo?.clickable) {
                    outputRole = 'clickable';
                    if (!name)
                        name = (node.childIds ?? [])
                            .map(id => byId.get(id))
                            .filter(child => child?.role?.value === 'StaticText')
                            .map(child => child?.name?.value ?? '')
                            .join(' ');
                }
                const emit =
                    role !== 'RootWebArea' &&
                    role !== 'WebArea' &&
                    !node.ignored &&
                    !!node.backendDOMNodeId &&
                    !ignored.has(role) &&
                    !(flattened.has(role) && outputRole !== 'clickable' && !name) &&
                    !(role === 'StaticText' && suppressText) &&
                    !(role === 'image' && (!name || interactiveNames.some(label => containsDescription(label, name))));
                let nextDepth = depth;
                if (emit) {
                    total++;
                    const ref = this.#ref(node.backendDOMNodeId!, session, generation, attachment);
                    const states: string[] = [];
                    if (properties.has('level')) states.push(`h${properties.get('level')}`);
                    for (const state of [
                        'checked',
                        'expanded',
                        'selected',
                        'pressed',
                        'disabled',
                        'required',
                        'readonly',
                        'invalid',
                        'focused',
                    ]) {
                        const v = properties.get(state);
                        if (state === 'checked' && v !== undefined)
                            states.push(v === 'mixed' ? 'mixed' : v === true || v === 'true' ? 'checked' : 'unchecked');
                        else if (state === 'expanded' && v !== undefined)
                            states.push(v === true || v === 'true' ? 'expanded' : 'collapsed');
                        else if (v === true || (state === 'invalid' && v && v !== 'false')) states.push(state);
                    }
                    let value =
                        geo?.password || role === 'password' || (!geo && (role === 'textbox' || role === 'searchbox'))
                            ? ''
                            : String(node.value?.value ?? '');
                    if (role === 'link' && properties.get('url')) {
                        try {
                            const link = new URL(properties.get('url'), url);
                            value = linkDestination(link, new URL(url));
                        } catch {
                            value = '';
                        }
                    }
                    const text = `${ref} ${outputRole}${states.length ? ` (${states.join(', ')})` : ''}${name ? ` ${quote(name)}` : ''}${value ? ` Value: ${role === 'link' ? linkValue(value) : quote(value)}` : ''}`;
                    const line = { ref, text, depth, role: outputRole, name, value };
                    searchable.push(line);
                    const b = geo ? geo.bounds : ancestorBounds;
                    const visible =
                        !!b &&
                        clip.right > clip.left &&
                        clip.bottom > clip.top &&
                        b[0] / dpr + offsetX + b[2] / dpr > clip.left &&
                        b[1] / dpr + offsetY + b[3] / dpr > clip.top &&
                        b[0] / dpr + offsetX < clip.right &&
                        b[1] / dpr + offsetY < clip.bottom;
                    if (
                        (mode !== 'interactive' || interactive.has(outputRole) || outputRole === 'clickable') &&
                        (mode !== 'viewport' || visible)
                    )
                        all.push(line);
                    if (properties.get('focused')) focused = line;
                    nextDepth++;
                }
                for (const id of node.childIds ?? []) {
                    const child = byId.get(id);
                    if (child)
                        await walk(
                            child,
                            nextDepth,
                            suppressText ||
                                (emit &&
                                    !!name &&
                                    (interactive.has(role) || role === 'heading' || outputRole === 'clickable')),
                            geo?.bounds ?? ancestorBounds,
                            emit && name && (interactive.has(outputRole) || outputRole === 'clickable')
                                ? [...interactiveNames, name]
                                : interactiveNames
                        );
                }
                if ((role === 'Iframe' || role === 'iframe') && node.backendDOMNodeId) {
                    const description = await send(
                        'DOM.describeNode',
                        { backendNodeId: node.backendDOMNodeId },
                        session
                    );
                    const childFrame = description.node?.frameId;
                    if (childFrame) {
                        const b = geo?.bounds ?? [0, 0, 0, 0];
                        const left = offsetX + b[0] / dpr;
                        const top = offsetY + b[1] / dpr;
                        const childClip = {
                            left: Math.max(clip.left, left),
                            top: Math.max(clip.top, top),
                            right: Math.min(clip.right, left + b[2] / dpr),
                            bottom: Math.min(clip.bottom, top + b[3] / dpr),
                        };
                        await load(childFrame, session, nextDepth, left, top, childClip);
                    }
                }
            };
            for (const node of nodes) if (!children.has(node.nodeId)) await walk(node, parentDepth, false);
        };
        await load();
        if (generation !== this.generation || attachment !== this.#attachment)
            throw new Error('Page changed while reading');
        this.#lines = searchable;
        const rendered = (line: Line) => `${'\t'.repeat(line.depth)}${line.text}`;
        let body: string[];
        if (!this.#previous || full) body = all.map(rendered);
        else {
            const old = new Map(this.#previous.map(line => [line.ref, line]));
            const current = new Set(all.map(line => line.ref));
            body = [];
            const oldCommon = this.#previous.filter(line => current.has(line.ref));
            const newCommon = all.filter(line => old.has(line.ref));
            const oldBefore = new Map(oldCommon.map((line, index) => [line.ref, oldCommon[index - 1]?.ref]));
            const newBefore = new Map(newCommon.map((line, index) => [line.ref, newCommon[index - 1]?.ref]));
            for (let i = 0; i < all.length; i++) {
                const line = all[i];
                const previous = old.get(line.ref);
                const anchor = i ? ` (after ${all[i - 1].ref})` : ' (at start)';
                if (!previous) body.push(`+ ${rendered(line)}${anchor}`);
                else if (oldBefore.get(line.ref) !== newBefore.get(line.ref)) body.push(`~ ${rendered(line)}${anchor}`);
                else if (rendered(previous) !== rendered(line)) body.push(`~ ${rendered(line)}`);
            }
            const removed = this.#previous
                .filter(line => !current.has(line.ref))
                .map(line => line.ref)
                .sort((a, b) => a - b);
            const ranges: string[] = [];
            for (let i = 0; i < removed.length; i++) {
                const start = removed[i];
                while (i + 1 < removed.length && removed[i + 1] === removed[i] + 1) i++;
                ranges.push(start === removed[i] ? `${start}` : `${start}-${removed[i]}`);
            }
            if (ranges.length) body.push(`- removed ${ranges.join(', ')}`);
            if (!body.length) body.push('No changes');
        }
        this.#previous = all;
        const result = [
            `Browser tab: 1, Title: ${quote(title)}, URL: ${quote(url)}`,
            ...body,
            ...(mode === 'viewport'
                ? [`Showing ${all.length} of ${total} lines, scroll or ask for the full page`]
                : []),
            ...(focused ? [`The focused element is ${focused.text}`] : []),
        ].join('\n');
        const notice = '\nObservation truncated to fit the result limit';
        if (result.length <= MAX_BROWSER_RESULT_TEXT_CHARS) return result;
        this.#previous = undefined;
        return result.slice(0, MAX_BROWSER_RESULT_TEXT_CHARS - notice.length) + notice;
    }

    find(query: { role?: string; name?: string; text?: string; max?: number }): string {
        const match = (value: string, part?: string) => !part || value.toLowerCase().includes(part.toLowerCase());
        const result = this.#lines
            .filter(
                line =>
                    match(line.role, query.role) &&
                    match(line.name, query.name) &&
                    match(`${line.name} ${line.value}`, query.text)
            )
            .slice(0, query.max ?? 20)
            .map(line => line.text)
            .join('\n');
        const notice = '\nFind results truncated to fit the result limit';
        return result.length <= MAX_BROWSER_RESULT_TEXT_CHARS
            ? result
            : result.slice(0, MAX_BROWSER_RESULT_TEXT_CHARS - notice.length) + notice;
    }
}
