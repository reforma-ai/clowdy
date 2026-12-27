import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

export type SaveAnswer = 'save' | 'discard';

/** The question a tab with unsaved edits asks before it closes. */
export const SavePrompt = observer(function SavePrompt({
    name,
    canSave,
    onAnswer,
}: {
    name: string;
    canSave: boolean;
    onAnswer: (answer: SaveAnswer) => void;
}) {
    const { modal } = useModalContext();
    const answer = (value: SaveAnswer) => {
        onAnswer(value);
        modal.cancel();
    };

    return (
        <Box gap="xl" padding="xxl">
            <Box gap="md">
                <Text variant="heading-3">{m.common_save_prompt({ name })}</Text>
                <Text variant="md" color="secondary">
                    {m.common_your_changes_are_lost_if_you_don_t_save_them()}
                </Text>
            </Box>
            <Box direction="row" gap="md" justify="end">
                <Button onPress={() => modal.cancel()}>{m.common_cancel()}</Button>
                <Button onPress={() => answer('discard')}>{m.common_don_t_save()}</Button>
                {canSave && (
                    <Button autoFocus color="primary" onPress={() => answer('save')}>
                        {m.common_save()}
                    </Button>
                )}
            </Box>
        </Box>
    );
});
