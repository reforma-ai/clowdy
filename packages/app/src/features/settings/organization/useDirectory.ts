import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { backends } from '../../backends';

import type { BackendBrowserDirectory, BackendBrowserOrganization } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

export function useOrganizationDirectory(webAuth: WebAuthBridge | undefined) {
    const root = useRootStore();
    const [data, setData] = useState<BackendBrowserDirectory>();
    const [error, setError] = useState('');
    const [refreshing, setRefreshing] = useState(false);
    const [revision, setRevision] = useState(0);
    const epoch = useRef(0);

    const reload = useCallback(
        (syncSpaces = false) => {
            setRefreshing(true);
            setRevision(value => value + 1);
            if (syncSpaces) {
                void (root.backends ?? backends).refresh().then(() => root.refreshSharedSpaces(true));
            }
        },
        [root]
    );

    /** Shows an organization that was just created before the account is read again. */
    const add = useCallback((created: BackendBrowserOrganization) => {
        setData(current =>
            current && !current.organizations.some(org => org.id === created.id)
                ? { ...current, organizations: [...current.organizations, created] }
                : current
        );
    }, []);

    /** Reflects an organization rename or icon change right away before the account is read again. */
    const patch = useCallback(
        (updated: Partial<BackendBrowserOrganization> & { id: string }) => {
            setData(current =>
                current
                    ? {
                          ...current,
                          organizations: current.organizations.map(org =>
                              org.id === updated.id ? { ...org, ...updated } : org
                          ),
                      }
                    : current
            );
            root.patchOrganization(updated);
        },
        [root]
    );

    useEffect(() => {
        setData(undefined);
    }, [webAuth, webAuth?.session.userId]);

    useEffect(() => {
        if (!webAuth) {
            setData(undefined);
            setError('');
            setRefreshing(false);
            return;
        }
        const generation = ++epoch.current;
        setRefreshing(true);
        setError('');
        void webAuth
            .request<BackendBrowserDirectory>('directory')
            .then(result => {
                if (generation !== epoch.current) return;
                if (result.account.id !== webAuth.session.userId) {
                    setData(undefined);
                    webAuth.onAccountChange();
                    return;
                }
                setData(result);
                root.recordDirectorySpaces(webAuth.session.backendId, result.spaces);
                root.recordDirectoryOrganizations(webAuth.session.backendId, result.organizations);
            })
            .catch(cause => {
                if (generation !== epoch.current) return;
                setError(m.web_couldn_t_load_your_organizations());
                if (webAuth.statusOfError?.(cause) === 401) {
                    setData(undefined);
                    webAuth.onAccountChange();
                }
            })
            .finally(() => {
                if (generation === epoch.current) setRefreshing(false);
            });
        return () => {
            ++epoch.current;
        };
    }, [webAuth, webAuth?.session.userId, revision, root]);

    const verifiedData = data && webAuth && data.account.id === webAuth.session.userId ? data : undefined;
    const requestedOrgId = root.ui.settingsOrganizationId;
    const organization = verifiedData?.organizations.find(
        org => org.id === requestedOrgId || org.shortId === requestedOrgId
    );
    const requestedMissing = Boolean(verifiedData && !refreshing && requestedOrgId && !organization);

    return {
        data: verifiedData,
        organization,
        requestedMissing,
        error,
        refreshing,
        reload,
        add,
        patch,
    };
}
