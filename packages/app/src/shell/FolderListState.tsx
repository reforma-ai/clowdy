import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

/** In place of the folders when they could not be had. */
export function FolderListError({
    text,
    onRetry,
    isDisabled,
}: {
    text: string;
    onRetry?: () => void;
    isDisabled?: boolean;
}) {
    return (
        <>
            <Text role="alert" variant="sm" color="danger" align="center" wrap="anywhere">
                {text}
            </Text>
            {onRetry && (
                <Button size="sm" variant="bordered" isDisabled={isDisabled} onPress={onRetry}>
                    {m.common_retry()}
                </Button>
            )}
        </>
    );
}

/** In place of the folders while they are on their way. */
export function FolderListLoading({ text }: { text: string }) {
    return (
        <Box direction="row" align="center" gap="sm">
            <Spinner size="xxs" aria-hidden="true" />
            <Text role="status" variant="sm" color="secondary" wrap="anywhere">
                <Shimmer>{text}</Shimmer>
            </Text>
        </Box>
    );
}
