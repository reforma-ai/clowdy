import { Image } from '@clowdy/components/Image';
import { User } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { type OrganizationIconSubject, useOrganizationIcon } from '../stores/hooks';
import styles from './ProjectIcon.module.css';

/** The side of the icons a picture stands in for. When `size` is omitted, the 16px mark takes 14px of room so names line up beside `<User />`. */
const ICON_ROOM = 14;

const rem = (pixels: number) => `${pixels / 16}rem`;

export interface OrganizationIconProps {
    organization: OrganizationIconSubject;
    /** Drawn side in pixels at standard text size. Omit for the 16px list mark aligned to 14px icons. */
    size?: number;
    connectionId?: string;
    src?: string;
}

/** An organization's mark: `<User />` for Personal, uploaded favicon when available, or a colored rounded initial square for team organizations. */
export const OrganizationIcon = observer(function OrganizationIcon({
    organization,
    size,
    connectionId,
    src,
}: OrganizationIconProps) {
    const loadedSrc = useOrganizationIcon(organization, connectionId);

    if (organization.personal) {
        return <User aria-hidden size={size} />;
    }

    const drawnSize = size ?? 16;
    const room =
        size === undefined
            ? { width: rem(drawnSize), height: rem(drawnSize), margin: rem((ICON_ROOM - drawnSize) / 2) }
            : { width: rem(drawnSize), height: rem(drawnSize) };
    const resolvedSrc = src ?? loadedSrc;

    if (resolvedSrc) {
        return <Image className={styles.picture} src={resolvedSrc} alt="" style={room} />;
    }

    const name = organization.name.trim();
    let hash = 0;
    for (const char of name) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;

    return (
        <span
            className={styles.initial}
            aria-hidden="true"
            data-initial={Array.from(name)[0]?.toLocaleUpperCase() || '?'}
            style={{
                ...room,
                fontSize: rem(drawnSize * 0.625),
                backgroundColor: `hsl(${hash % 360} 52% 78%)`,
            }}
        />
    );
});
