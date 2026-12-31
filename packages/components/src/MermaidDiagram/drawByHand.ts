import { absolutize, normalize, parsePath, serialize } from 'path-data-parser';

const shapes = 'path, rect, line, polygon, polyline, circle, ellipse';
const shapeAttribute = 'data-hand-drawn-shape';
const geometryProperties = ['x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'd'];

function pathOf(shape: Element): string {
    const value = (name: string) => Number(shape.getAttribute(name)?.trim().replace(/px$/, '') ?? 0);
    switch (shape.localName) {
        case 'path':
            return shape.getAttribute('d') ?? '';
        case 'line':
            return `M${value('x1')},${value('y1')} L${value('x2')},${value('y2')}`;
        case 'polygon':
        case 'polyline':
            return `M${shape.getAttribute('points') ?? ''}${shape.localName === 'polygon' ? ' Z' : ''}`;
        case 'rect': {
            const x = value('x');
            const y = value('y');
            const width = value('width');
            const height = value('height');
            if (width <= 0 || height <= 0) return '';
            const right = x + width;
            const bottom = y + height;
            const rx = Math.min(width / 2, value(shape.hasAttribute('rx') ? 'rx' : 'ry'));
            const ry = Math.min(height / 2, value(shape.hasAttribute('ry') ? 'ry' : 'rx'));
            if (!rx || !ry) return `M${x},${y} H${right} V${bottom} H${x} Z`;
            const arc = `A${rx},${ry} 0 0 1`;
            return `M${x + rx},${y} H${right - rx} ${arc} ${right},${y + ry} V${bottom - ry}
                ${arc} ${right - rx},${bottom} H${x + rx} ${arc} ${x},${bottom - ry} V${y + ry} ${arc} ${x + rx},${y} Z`;
        }
        case 'circle':
        case 'ellipse': {
            const x = value('cx');
            const y = value('cy');
            const circle = shape.localName === 'circle';
            const rx = value(circle ? 'r' : 'rx');
            const ry = value(circle ? 'r' : 'ry');
            if (rx <= 0 || ry <= 0) return '';
            const arc = `A${rx},${ry} 0 0 1`;
            return `M${x + rx},${y} ${arc} ${x},${y + ry} ${arc} ${x - rx},${y} ${arc} ${x},${y - ry} ${arc} ${x + rx},${y} Z`;
        }
        default:
            return '';
    }
}

function bowPath(path: string, seed: number, shape: Element, layeredOutline: boolean): string {
    const segments = normalize(absolutize(parsePath(path)));
    const result: typeof segments = [];
    const rectangle = shape.localName === 'rect';
    const maxBow = shape.matches('.actor-line') ? 0.9 : 3.6;
    let x = 0;
    let y = 0;
    let startX = 0;
    let startY = 0;
    let changed = false;

    for (const segment of segments) {
        const { key, data } = segment;
        const [endX, endY] = key === 'Z' ? [startX, startY] : data.slice(-2);

        if (key === 'M') {
            [startX, startY] = [endX, endY];
        }

        const dx = endX - x;
        const dy = endY - y;
        const length = Math.hypot(dx, dy);
        if (key !== 'M' && length >= 16) {
            // Move the control points sideways while keeping joins and arrow endpoints in place.
            const variation = Math.sin(seed * 599.77 + (x + endX) * 0.379 + (y + endY) * 0.719);
            const amount = rectangle ? Math.min(length * 0.055, 5.5) : Math.min(length * 0.028, maxBow);
            const bow = amount * (variation < 0 ? -1 : 1) * (0.6 + 0.4 * Math.abs(variation));
            const direction = layeredOutline && (dx < 0 || (dx === 0 && dy < 0)) ? -1 : 1;
            const offsetX = (-dy / length) * bow * direction;
            const offsetY = (dx / length) * bow * direction;
            // Rough.js can encode the same straight span with different control points in each pass.
            const straightCubic =
                layeredOutline &&
                key === 'C' &&
                Math.abs((data[0] - x) * dy - (data[1] - y) * dx) < 0.001 &&
                Math.abs((data[2] - x) * dy - (data[3] - y) * dx) < 0.001;
            const [x1, y1, x2, y2] =
                key === 'C' && !straightCubic ? data : [x + dx / 3, y + dy / 3, endX - dx / 3, endY - dy / 3];
            // Lifelines and other connectors can meet a rectangle at the midpoint of its side.
            const exitOffset = rectangle ? -1 : layeredOutline ? 1 : 0.7;
            result.push({
                key: 'C',
                data: [x1 + offsetX, y1 + offsetY, x2 + offsetX * exitOffset, y2 + offsetY * exitOffset, endX, endY],
            });
            if (key === 'Z') result.push(segment);
            changed = true;
        } else {
            result.push(segment);
        }
        [x, y] = [endX, endY];
    }

    return changed ? serialize(result) : '';
}

function* styleRules(rules: CSSRuleList): Iterable<CSSStyleRule> {
    for (const rule of rules) {
        if (rule instanceof CSSStyleRule) yield rule;
        if ('cssRules' in rule) yield* styleRules((rule as CSSGroupingRule).cssRules);
    }
}

export function drawByHand(root: Element) {
    // Some classic Mermaid shapes still use Rough.js with separate fill and stroke paths.
    // Bend their shared geometry identically and paint each layer only as intended.
    const outlineSeeds = new Map<Element, number>();
    let seed = 0;
    for (const outline of root.querySelectorAll('g.outer-path')) {
        const [fill, stroke] = outline.children;
        if (
            outline.children.length === 2 &&
            fill.matches('path[fill][stroke="none"]:not([id])') &&
            stroke.matches('path[stroke][fill="none"]:not([id])') &&
            fill.getAttribute('style') === stroke.getAttribute('style')
        ) {
            outlineSeeds.set(outline, ++seed);
            (fill as SVGElement).style.setProperty('stroke', 'none', 'important');
            (stroke as SVGElement).style.setProperty('fill', 'none', 'important');
        }
    }

    const canReplaceShapes = typeof CSSStyleSheet !== 'undefined' && 'replaceSync' in CSSStyleSheet.prototype;
    const sheets = canReplaceShapes
        ? [...root.querySelectorAll('style')].map(style => {
              const sheet = new CSSStyleSheet();
              sheet.replaceSync(style.textContent ?? '');
              return { style, sheet, rules: [...styleRules(sheet.cssRules)] };
          })
        : [];
    const hasGeometry = (style: CSSStyleDeclaration) => geometryProperties.some(name => style.getPropertyValue(name));
    const geometryRules = sheets.flatMap(({ rules }) => rules.filter(rule => hasGeometry(rule.style)));
    let replaced = false;
    for (const shape of root.querySelectorAll<SVGElement>(canReplaceShapes ? shapes : 'path')) {
        if (
            shape.closest('defs, marker, clipPath, mask, pattern, text, foreignObject, .label, .edgeLabel, .label-icon')
        ) {
            continue;
        }
        // For example, Mermaid's state boxes can specify rounded corners through CSS.
        if (hasGeometry(shape.style) || geometryRules.some(rule => shape.matches(rule.selectorText))) continue;
        const path = pathOf(shape);
        if (!path) continue;
        const outlineSeed = shape.parentElement ? outlineSeeds.get(shape.parentElement) : undefined;
        let bowed: string;
        try {
            bowed = bowPath(path, outlineSeed ?? ++seed, shape, outlineSeed !== undefined);
        } catch {
            // A shape with path syntax the parser doesn't handle can keep its original geometry.
            continue;
        }
        if (!bowed) continue;
        if (shape.localName === 'path') {
            shape.setAttribute('d', bowed);
            continue;
        }

        const replacement = root.ownerDocument.createElementNS(root.namespaceURI, 'path') as SVGPathElement;
        for (const { namespaceURI, name, value } of shape.attributes)
            replacement.setAttributeNS(namespaceURI, name, value);
        replacement.setAttribute(shapeAttribute, shape.localName);
        replacement.setAttribute('d', bowed);
        // An SVG line has no interior, but an open path can fill the area between the curve and its chord.
        if (shape.localName === 'line') replacement.style.setProperty('fill', 'none', 'important');
        replacement.append(...shape.childNodes);
        shape.replaceWith(replacement);
        replaced = true;
    }

    if (!replaced) return;
    // Match the original element types with the same specificity, including selectors for real paths.
    for (const { style, sheet, rules } of sheets) {
        for (const rule of rules) {
            rule.selectorText = rule.selectorText.replace(
                /(^|[\s>+~,(])(path|rect|line|polygon|polyline|circle|ellipse)(?=$|[\s.#:[>+~,)])/g,
                (_, prefix: string, tag: string) =>
                    tag === 'path'
                        ? `${prefix}path:where(:not([${shapeAttribute}]))`
                        : `${prefix}:is(${tag}, :where([${shapeAttribute}="${tag}"]))`
            );
        }
        style.textContent = [...sheet.cssRules].map(rule => rule.cssText).join('\n');
    }
}
