// @vitest-environment happy-dom

import { setLocale } from '@clowdy/i18n';
import { getSearchQuery, openSearchPanel, SearchQuery, search, setSearchQuery } from '@codemirror/search';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, expect, it } from 'vitest';

import { localizedEditorPhrases, observeEditorLocale } from '../src/react/editor/editorPhrases';

afterEach(() => setLocale('en'));

it('updates an open search panel while keeping the search query and selection', () => {
    const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
            doc: 'abc abc',
            selection: { anchor: 4, head: 7 },
            extensions: [search(), localizedEditorPhrases()],
        }),
    });
    const stop = observeEditorLocale(view);

    try {
        openSearchPanel(view);
        view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: 'bc' })) });
        setLocale('es');

        expect({
            searchLabel: view.dom.querySelector('input[name="search"]')?.getAttribute('aria-label'),
            searchQuery: getSearchQuery(view.state).search,
            selection: view.state.selection.main.toJSON(),
        }).toEqual({ searchLabel: 'Buscar', searchQuery: 'bc', selection: { anchor: 4, head: 7 } });
    } finally {
        stop();
        view.destroy();
        view.dom.remove();
    }
});
