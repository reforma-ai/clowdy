/** Runs in the resolved element's renderer context; no page text is returned to the caller. */
export const SELECT_TEXT_FUNCTION = `function(text, prefix, suffix, selectionType, preview) {
    const control = this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement;
    if (this instanceof HTMLInputElement && this.type.toLowerCase() === 'password') return 'secure';
    if (this instanceof HTMLInputElement && !['text', 'search', 'url', 'tel'].includes(this.type.toLowerCase())) return 'unsupported';
    let source, node, selection;
    if (control) {
        if (typeof this.value !== 'string' || typeof this.setSelectionRange !== 'function') return 'unsupported';
        source = this.value;
    } else {
        // Only a single text node has an unambiguous mapping between visible text and DOM offsets.
        if (!this.isContentEditable || this.childNodes.length !== 1 || this.firstChild.nodeType !== 3) return 'unsupported';
        node = this.firstChild;
        source = node.data;
        selection = this.ownerDocument.getSelection();
        if (typeof source !== 'string' || !selection || typeof selection.setBaseAndExtent !== 'function') return 'unsupported';
    }
    const matches = [];
    let position = 0;
    while (position <= source.length - text.length) {
        const start = source.indexOf(text, position);
        if (start === -1) break;
        if (source.slice(0, start).endsWith(prefix) && source.slice(start + text.length).startsWith(suffix)) matches.push(start);
        if (matches.length > 1) break;
        position = start + 1;
    }
    if (matches.length !== 1) return 'ambiguous';
    if (preview) return 'ok';
    const start = selectionType === 'cursor_after' ? matches[0] + text.length : matches[0];
    const end = selectionType === 'text' ? start + text.length : start;
    try {
        if (control) this.setSelectionRange(start, end);
        else selection.setBaseAndExtent(node, start, node, end);
    } catch { return 'unsupported'; }
    return 'ok';
}`;
