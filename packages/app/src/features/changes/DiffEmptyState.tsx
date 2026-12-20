import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as localizedMessages from '@clowdy/i18n/messages';

import { CARD_TEXT } from './cardView';

type Props = { label: string } | { error: string; onRetry: () => void };

/** The same empty or failed patch presentation for changed and stashed files. */
export function DiffEmptyState(props: Props) {
    if ('label' in props) return <PanelEmptyState fill={false} label={props.label} />;

    return (
        <PanelEmptyState
            fill={false}
            title={CARD_TEXT.error}
            description={props.error}
            action={
                <Button variant="filling" color="secondary" size="sm" onPress={props.onRetry}>
                    {localizedMessages.desktop_try_again()}
                </Button>
            }
        />
    );
}
