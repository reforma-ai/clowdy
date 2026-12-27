import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { ArrowLeft, ArrowRight, Close, Refresh } from '@clowdy/icons/14';

interface BrowserNavigationButtonsProps {
    back?: () => void;
    forward?: () => void;
    reload?: () => void;
    stop?: () => void;
}

export function BrowserNavigationButtons({ back, forward, reload, stop }: BrowserNavigationButtonsProps) {
    return (
        <>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label={m.desktop_settings_copy_back()}
                isDisabled={!back}
                onPress={back}
            >
                <ArrowLeft />
            </Button>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label={m.desktop_settings_copy_forward()}
                isDisabled={!forward}
                onPress={forward}
            >
                <ArrowRight />
            </Button>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label={stop ? m.desktop_connections_stop_loading() : 'Reload'}
                isDisabled={!stop && !reload}
                onPress={stop ?? reload}
            >
                {stop ? <Close /> : <Refresh />}
            </Button>
        </>
    );
}
