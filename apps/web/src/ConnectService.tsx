import { ListBox, ListBoxItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import { useCallback, useEffect, useRef, useState } from 'react';

import { AuthCard, authStyles, AuthButton as Button } from './AuthCard';
import { AuthError, auth } from './auth';

import type { IntegrationSignInAccounts, IntegrationSignInPage, IntegrationSignInProblem } from '@clowdy/protocol';
import type { ConnectEntry } from './connectEntry';

type Problem = IntegrationSignInProblem['problem'] | 'forbidden' | 'unavailable' | 'failed';

/**
 * Connects a service to an Organization: the person signs in there, and picks one of the accounts that are theirs. Nothing is connected before they press Connect. `entry` is what the
 * address said when the page was loaded.
 */
export function ConnectService({ entry, csrf }: { entry: ConnectEntry; csrf: string }) {
    const { service, organization } = entry;
    const [page, setPage] = useState<IntegrationSignInPage>();
    const [found, setFound] = useState<IntegrationSignInAccounts>();
    const [chosen, setChosen] = useState<string>();
    const [connected, setConnected] = useState<string>();
    const [problem, setProblem] = useState<Problem>();
    const [isPending, setPending] = useState(false);
    const isBusy = useRef(false);
    // The page asks for its session again on every focus, and each answer has a new token.
    const token = useRef(csrf);
    token.current = csrf;

    const run = useCallback(async (work: () => Promise<Problem | void>) => {
        if (isBusy.current) return;
        isBusy.current = true;
        setPending(true);
        setProblem(undefined);
        try {
            setProblem((await work()) ?? undefined);
        } catch (error) {
            const status = error instanceof AuthError ? error.status : 0;
            setProblem(
                status === 403 ? 'forbidden' : status === 400 || status === 404 ? 'unavailable' : ('failed' as const)
            );
        } finally {
            isBusy.current = false;
            setPending(false);
        }
    }, []);

    const begin = () =>
        run(async () => {
            const { url } = await auth<{ url: string }>('connect/begin', { service, organization }, token.current);
            window.location.assign(url);
        });
    const connect = () =>
        run(async () => {
            if (!found || !chosen) return;
            const answer = await auth<{ name: string } | IntegrationSignInProblem>(
                'connect/choose',
                { state: found.state, account: chosen },
                token.current
            );
            if ('problem' in answer) {
                setFound(undefined);
                return answer.problem;
            }
            setConnected(answer.name);
        });

    useEffect(() => {
        if (!organization) return;
        void run(async () => {
            const query = new URLSearchParams({ service, organization });
            setPage(await auth<IntegrationSignInPage>(`connect?${query}`));
            const { returned, isAdded } = entry;
            // Once, whatever comes of it: also when the page is drawn again after a new sign-in to Clowdy.
            entry.returned = undefined;
            entry.isAdded = false;
            if (returned === 'cancelled') return 'refused';
            if (returned) {
                const answer = await auth<IntegrationSignInAccounts | IntegrationSignInProblem>(
                    'connect/finish',
                    returned,
                    token.current
                );
                if ('problem' in answer) return answer.problem;
                // Another walk in the same tab can have changed the Organization that the address stands for. This one is what gets connected.
                setPage(answer);
                setFound(answer);
                setChosen(answer.accounts.find(({ taken }) => !taken)?.key);
            } else if (isAdded) {
                const { url } = await auth<{ url: string }>('connect/begin', { service, organization }, token.current);
                window.location.assign(url);
            }
        });
    }, [entry, service, organization, run]);

    if (!organization)
        return (
            <AuthCard title={m.org_services_title()}>
                <Text>{m.web_connect_from_settings()}</Text>
            </AuthCard>
        );
    if (!page)
        return (
            <AuthCard title={m.org_services_title()}>
                {problem ? (
                    <Text role="alert" color="danger">
                        {problem === 'forbidden'
                            ? m.web_connect_forbidden()
                            : problem === 'unavailable'
                              ? m.web_connect_unavailable()
                              : m.web_couldn_t_reach_the_backend_try_again()}
                    </Text>
                ) : (
                    <Text role="status" color="secondary">
                        {m.desktop_loading_app()}
                    </Text>
                )}
            </AuthCard>
        );
    const name = page.service;
    if (connected)
        return (
            <AuthCard
                title={m.web_connect_done({ name: connected, organization: page.organization })}
                caption={m.web_you_can_close_this_page_and_return_to_clowdy()}
            />
        );
    const title = m.web_connect_title({ service: name, organization: page.organization });
    const PROBLEMS: Record<Problem, () => string> = {
        expired: m.web_connect_expired,
        refused: () => m.web_connect_refused({ service: name }),
        taken: m.web_connect_taken,
        forbidden: m.web_connect_forbidden,
        unavailable: m.web_connect_unavailable,
        failed: m.web_couldn_t_reach_the_backend_try_again,
    };
    const alert = problem && (
        <Text role="alert" color="danger">
            {PROBLEMS[problem]()}
        </Text>
    );
    const add = (label: string) => (
        // In this tab, which knows the Organization when the service sends the person back.
        <Button variant="bordered" color="secondary" isDisabled={isPending} href={page.addAddress}>
            {label}
            <ArrowUpRight aria-hidden />
        </Button>
    );

    if (!found)
        return (
            <AuthCard title={title} caption={m.web_connect_explain({ service: name })}>
                {alert}
                <div className={authStyles.actions}>
                    <Button color="primary" isPending={isPending} onPress={() => void begin()}>
                        {problem ? m.web_connect_again() : m.web_connect_continue({ service: name })}
                    </Button>
                </div>
            </AuthCard>
        );
    if (found.accounts.length === 0)
        return (
            <AuthCard title={title}>
                <Text>{m.web_connect_none({ service: name })}</Text>
                {alert}
                <div className={authStyles.actions}>{add(m.web_connect_install({ service: name }))}</div>
            </AuthCard>
        );
    return (
        <AuthCard title={title} caption={m.web_connect_choose()}>
            <ListBox
                aria-label={m.web_connect_choose()}
                size="lg"
                selectionMode="single"
                disallowEmptySelection
                selectedKeys={chosen ? [chosen] : []}
                disabledKeys={found.accounts.filter(({ taken }) => taken).map(({ key }) => key)}
                onSelectionChange={keys => setChosen(String([...(keys as Set<string>)][0]))}
            >
                {found.accounts.map(({ key, name: account, taken }) => (
                    <ListBoxItem
                        key={key}
                        id={key}
                        text={account}
                        textValue={account}
                        stacked={taken !== undefined}
                        description={taken && (taken === 'here' ? m.web_connect_here() : m.web_connect_elsewhere())}
                    />
                ))}
            </ListBox>
            {alert}
            <div className={authStyles.actions}>
                <Button color="primary" isPending={isPending} isDisabled={!chosen} onPress={() => void connect()}>
                    {m.web_connect_action()}
                </Button>
                {add(m.web_connect_install_other())}
            </div>
        </AuthCard>
    );
}
