import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
// Fork wears the thread's mark until a Fork icon is drawn: swapping it is this one import.
import { Split as ForkIcon, NewChat } from '@clowdy/icons/14';

export interface ForkMenuProps {
    /**
     * Fork the chat at this answer, in a new chat. For an agent that can cut its session there it is a copy of the session; for one that cannot (Cursor has no `session/fork`, an
     * answer from before the rewind points or one of a stopped turn has none) the caller hands the conversation to the chat's own agent as a file, which the person sees as the same Fork.
     */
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
                tooltip="Fork"
                tooltipPlacement="bottom"
                aria-label="Fork"
                isPending={state === 'pending'}
                isDisabled={state === 'blocked'}
            >
                <ForkIcon />
            </Button>
            <Popover placement="bottom start" spacing="xs" width={240}>
                <Menu aria-label="Fork" size="sm" onAction={key => (key === FORK ? onFork() : onHandoff?.())}>
                    <MenuItem id={FORK} icon={<ForkIcon />} text="Fork" />
                    {onHandoff && <MenuItem id={HANDOFF} icon={<NewChat />} text="Hand off to a new chat" />}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}
