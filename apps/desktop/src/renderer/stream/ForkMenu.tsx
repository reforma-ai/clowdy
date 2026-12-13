import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
// Fork wears the thread's mark until a Fork icon is drawn: swapping it is this one import.
import { Split as ForkIcon, NewChat } from '@clowdy/icons/14';

export interface ForkMenuProps {
    /** Fork the chat at this answer in a new chat by copying the agent session at this rewind point. */
    onFork: () => void;
    /** A fork is being made: `pending` on the menu that started it, `blocked` on the others, so there is one at a time. */
    state?: 'pending' | 'blocked';
    /** Open an unsent draft with the conversation up to this answer attached. */
    onHandoff?: () => void;
}

const FORK = 'fork';
const HANDOFF = 'handoff';

/**
 * The answer menu offers Fork and an unsent handoff draft through this answer.
 */
export function ForkMenu({ onFork, state, onHandoff }: ForkMenuProps) {
    return (
        <MenuTrigger>
            <Button
                variant="filling"
                size="xs"
                iconOnly
                tooltip={m.desktop_conversation_fork()}
                tooltipPlacement="bottom"
                aria-label={m.desktop_conversation_fork()}
                isPending={state === 'pending'}
                isDisabled={state === 'blocked'}
            >
                <ForkIcon />
            </Button>
            <Popover placement="bottom start" spacing="xs" width={240}>
                <Menu
                    aria-label={m.desktop_conversation_fork()}
                    size="sm"
                    onAction={key => (key === FORK ? onFork() : onHandoff?.())}
                >
                    <MenuItem id={FORK} icon={<ForkIcon />} text={m.desktop_conversation_fork()} />
                    {onHandoff && (
                        <MenuItem
                            id={HANDOFF}
                            icon={<NewChat />}
                            text={m.desktop_conversation_hand_off_to_a_new_chat()}
                        />
                    )}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}
