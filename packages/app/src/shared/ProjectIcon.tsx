import { Image } from '@clowdy/components/Image';
import { HomeFilled } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { useProjectIcon, useRootStore } from '../stores';
import styles from './ProjectIcon.module.css';

import type { Project } from '@clowdy/protocol';

/** The side of the icons a picture stands in for. The picture takes their room, so names line up whatever each project shows. */
const ICON_ROOM = 14;

export interface ProjectIconProps {
    project: Project;
    /** How large a picture is drawn, in pixels. It takes the room of a 14px icon either way. */
    size?: number;
}

/** A project's picture, or a colored initial when it has none. */
export const ProjectIcon = observer(function ProjectIcon({ project, size = 16 }: ProjectIconProps) {
    const src = useProjectIcon(project);
    const root = useRootStore();
    const shared = root.allSharedSpaces.find(choice => keyOf(choice) === project.id);

    if (!src) {
        if (project.personal) return <HomeFilled />;
        const name = project.name.trim();
        let hash = 0;
        const colorKey = shared ? `${name}:${shared.connection.backendId}` : name;
        for (const char of colorKey) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
        return (
            <span
                className={styles.initial}
                aria-hidden="true"
                data-initial={Array.from(name)[0]?.toLocaleUpperCase() || '?'}
                style={{
                    width: size,
                    height: size,
                    margin: (ICON_ROOM - size) / 2,
                    backgroundColor: `hsl(${hash % 360} 52% 78%)`,
                }}
            />
        );
    }

    return (
        <Image
            className={styles.picture}
            src={src}
            alt=""
            width={size}
            height={size}
            style={{ margin: (ICON_ROOM - size) / 2 }}
        />
    );
});
