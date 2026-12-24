import { observer } from 'mobx-react-lite';

import { useRootStore } from '../../stores';
import { updateOffer } from '../../updateOffer';
import { InvitationCard } from './InvitationCard';
import { StarCard } from './StarCard';
import { UpdateCard } from './UpdateCard';

export const ChatListCard = observer(function ChatListCard() {
    const root = useRootStore();
    const restart = updateOffer.get();

    return (
        <>
            {restart && <UpdateCard onRestart={restart} />}
            <InvitationCard hidden={restart !== null} />
            {!restart && root.pendingInvitations.length === 0 && <StarCard />}
        </>
    );
});
