import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { reaction } from 'mobx';

import type { AppLocale } from '@clowdy/i18n';

const phrases = new Compartment();
type EditorLabel = (locale: AppLocale) => string;

function phrasesFor(locale: AppLocale, label?: EditorLabel) {
    const options = { locale };
    const translations = EditorState.phrases.of({
        Find: m.common_editor_find({}, options),
        Replace: m.common_replace({}, options),
        next: m.common_editor_next({}, options),
        previous: m.common_editor_previous({}, options),
        all: m.common_editor_all({}, options),
        'match case': m.common_editor_match_case({}, options),
        regexp: m.common_editor_regexp({}, options),
        'by word': m.common_editor_by_word({}, options),
        replace: m.common_editor_replace({}, options),
        'replace all': m.common_editor_replace_all({}, options),
        close: m.common_editor_close({}, options),
        'Go to line': m.common_editor_go_to_line({}, options),
        go: m.common_editor_go({}, options),
        'current match': m.common_editor_current_match({}, options),
        'on line': m.common_editor_on_line({}, options),
        'replaced match on line $': m.common_editor_replaced_on_line({ line: '$' }, options),
        'replaced $ matches': m.common_editor_replaced_matches({ count: '$' }, options),
        'folded code': m.common_editor_folded_code({}, options),
        unfold: m.common_editor_unfold({}, options),
        'Folded lines': m.common_editor_folded_lines({}, options),
        'Unfolded lines': m.common_editor_unfolded_lines({}, options),
        to: m.common_editor_line_range_to({}, options),
        'Control character': m.common_editor_control_character({}, options),
        '$ unchanged lines': m.common_editor_unchanged_lines({ count: '$' }, options),
    });
    return label ? [translations, EditorView.contentAttributes.of({ 'aria-label': label(locale) })] : translations;
}

export function localizedEditorPhrases(label?: EditorLabel) {
    return phrases.of(phrasesFor(getLocale(), label));
}

export function observeEditorLocale(view: EditorView, label?: EditorLabel) {
    return reaction(getLocale, locale => {
        if (!phrases.get(view.state)) return;

        // CodeMirror creates its search panel and gutter labels when it builds the view.
        // Keep the editor state and scroll position while recreating those controls.
        const scroll = view.scrollSnapshot();
        const transaction = view.state.update({ effects: phrases.reconfigure(phrasesFor(locale, label)) });
        view.setState(transaction.state);
        view.dispatch({ effects: scroll });
    });
}
