import CodeBlock from '@tiptap/extension-code-block';
import { DOMSerializer } from '@tiptap/pm/model';
import { createRoot } from 'react-dom/client';

import { MermaidDiagram } from '../MermaidDiagram';

export const MermaidCodeBlock = CodeBlock.extend({
    addNodeView() {
        return ({ node, editor, getPos }) => {
            // Keep the regular code block's exact schema DOM, including the language class.
            const { dom: pre, contentDOM } = DOMSerializer.renderSpec(document, node.type.spec.toDOM!(node));
            if (node.attrs.language !== 'mermaid' || !(pre instanceof HTMLElement) || !contentDOM) {
                return { dom: pre, contentDOM };
            }

            const dom = document.createElement('div');
            const preview = document.createElement('div');
            preview.contentEditable = 'false';
            dom.append(preview, pre);

            const root = createRoot(preview);
            let source = node.textContent;
            let lastSource: string | undefined;
            let lastForceSource = false;

            function render() {
                const pos = getPos();
                const { from, to } = editor.state.selection;
                // The keyboard can enter a code block even when its preview is visible.
                const forceSource = editor.isFocused && pos != null && from > pos && to <= pos + source.length + 1;
                if (source === lastSource && forceSource === lastForceSource) {
                    return;
                }
                lastSource = source;
                lastForceSource = forceSource;
                root.render(
                    <MermaidDiagram
                        source={source}
                        forceSource={forceSource}
                        onPreviewVisibilityChange={visible => {
                            pre.hidden = visible;
                        }}
                    />
                );
            }

            render();
            editor.on('transaction', render).on('focus', render).on('blur', render);
            return {
                dom,
                contentDOM,
                update(updated) {
                    if (updated.type !== node.type || updated.attrs.language !== 'mermaid') {
                        return false;
                    }
                    source = updated.textContent;
                    render();
                    return true;
                },
                stopEvent: event => event.target instanceof Node && preview.contains(event.target),
                ignoreMutation: mutation => mutation.type !== 'selection' && !contentDOM.contains(mutation.target),
                destroy() {
                    editor.off('transaction', render).off('focus', render).off('blur', render);
                    // The editor may be mounting or unmounting inside another React commit.
                    queueMicrotask(() => root.unmount());
                },
            };
        };
    },
});
