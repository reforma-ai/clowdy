import { Image } from '@clowdy/components/Image';
import { HomeFilled } from '@clowdy/icons/14';

import { useProjectIcon } from '../stores';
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
export function ProjectIcon({ project, size = 16 }: ProjectIconProps) {
    const src = useProjectIcon(project);

    if (!src) {
        if (project.personal) return <HomeFilled />;
        const name = project.name.trim();
        let hash = 0;
        for (const char of name) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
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
}
