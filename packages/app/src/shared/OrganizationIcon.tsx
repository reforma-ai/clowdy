import { Business, User } from '@clowdy/icons/14';

import type { BackendBrowserOrganization } from '@clowdy/protocol';

/** An organization's mark. The personal one shows a person: the house is the mark of the Personal Space, which stands beside it. */
export function OrganizationIcon({
    organization,
    size,
}: {
    organization: Pick<BackendBrowserOrganization, 'personal'>;
    size?: number;
}) {
    const Icon = organization.personal ? User : Business;
    return <Icon aria-hidden size={size} />;
}
