import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { useEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import {
    discoverPackageScripts,
    type PackageScript,
    savePackageScript,
    suggestedScripts,
} from '../servers/packageScripts';
import { type PlaceServers, type ServerRow, serversOf } from '../servers/serversStore';
import styles from './SummaryServers.module.css';

const INITIAL_SCRIPTS = 6;
const keyOf = ({ cwd, name }: PackageScript) => `${cwd}:${name}`;

export function SummaryPackageScripts({
    servers,
    rows,
    empty,
}: {
    servers: PlaceServers;
    rows: ServerRow[];
    empty: boolean;
}) {
    const transport = usePlaceTransport();
    const { projectId, folderId, workspaceId } = servers.key;
    const files = useMemo(
        () => transport.fileSystem(projectId, folderId, workspaceId),
        [transport, projectId, folderId, workspaceId]
    );
    const [scripts, setScripts] = useState<PackageScript[]>();
    const [adding, setAdding] = useState<string>();
    const writeInFlight = useRef(false);
    const [expanded, setExpanded] = useState(false);

    useEffect(() => {
        let active = true;
        const read = async () => {
            try {
                const found = files.capabilities?.readonly ? [] : await discoverPackageScripts(files);
                if (active) setScripts(found);
            } catch {
                if (active) setScripts([]);
            }
        };
        void read();

        return () => {
            active = false;
        };
    }, [files]);

    async function add(script: PackageScript) {
        if (writeInFlight.current) return;

        writeInFlight.current = true;
        setAdding(keyOf(script));
        try {
            const checkout = workspaceId ? transport.fileSystem(projectId, folderId) : undefined;
            await savePackageScript(files, checkout, script);
            await serversOf(transport).refresh(servers.key);
        } catch {
            toast.error({ title: m.desktop_conversation_could_not_add_script({ script: script.name }) });
        } finally {
            writeInFlight.current = false;
            setAdding(undefined);
        }
    }

    if (!scripts) return null;

    const suggestions = suggestedScripts(
        scripts,
        rows.map(row => row.server)
    );
    if (suggestions.length === 0) {
        return empty ? (
            <Text variant="xs" color="secondary" className={styles.explanation}>
                {m.desktop_conversation_no_commands_or_links()}
            </Text>
        ) : null;
    }

    const label = m.desktop_conversation_package_scripts();
    const shown = expanded ? suggestions : suggestions.slice(0, INITIAL_SCRIPTS);

    return (
        <div className={styles.suggestions}>
            <Text variant="xs" color="secondary">
                {label}
            </Text>
            <GridList
                aria-label={label}
                aria-busy={adding !== undefined || undefined}
                className={styles.scripts}
                layout="grid"
                disabledKeys={adding !== undefined ? suggestions.map(keyOf) : undefined}
            >
                {shown.map(script => {
                    const label = script.cwd ? `${script.name} (${script.cwd})` : script.name;

                    return (
                        <GridListItem
                            key={keyOf(script)}
                            id={keyOf(script)}
                            aria-label={m.desktop_conversation_add_script({ script: label })}
                            className={styles.script}
                            icon={<Plus />}
                            onAction={() => void add(script)}
                        >
                            {label}
                        </GridListItem>
                    );
                })}
            </GridList>
            {suggestions.length > INITIAL_SCRIPTS && (
                <Button
                    variant="inline"
                    color="secondary"
                    aria-expanded={expanded}
                    onPress={() => setExpanded(!expanded)}
                >
                    {expanded ? m.desktop_conversation_show_less() : m.common_show_more()}
                </Button>
            )}
        </div>
    );
}
