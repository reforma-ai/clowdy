import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { FormField } from '@clowdy/components/FormField';
import { Input, PasswordInput } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import * as m from '@clowdy/i18n/messages';
import { mcpServerInputSchema } from '@clowdy/protocol';
import { useState } from 'react';

import { ResourceAccessFields } from '../organization/ResourceAccessDialog';
import { formatCommandLine, parseCommandLine } from '../providers/commandLine';
import { bearerAuthorization, isAuthorizationHeader } from './bearerAuthorization';

import type { BackendMcpServer, BackendMcpServerInput, McpServerEntry, McpServerInput } from '@clowdy/protocol';
import type { ResourceAccessMembers, ResourceAccessValue } from '../organization/ResourceAccessDialog';

export interface OrganizationMcpDialogProps {
    server?: BackendMcpServer;
    localServer?: McpServerEntry;
    teamId: string;
    organizationName: string;
    spaces?: readonly { id: string; name: string }[];
    /** Undefined offers all organization Spaces, null fixes organization scope. */
    spaceId?: string | null;
    loadMembers: () => Promise<ResourceAccessMembers>;
    onSave: (input: BackendMcpServerInput) => Promise<void>;
    onSaveLocal?: (input: McpServerInput) => Promise<void>;
    /** Open a local server directly in the sharing flow. */
    shareByDefault?: boolean;
}

function formatSecrets(
    names: readonly string[] | undefined,
    values: Record<string, string> | undefined,
    separator: string
) {
    return (names ?? Object.keys(values ?? {})).map(key => `${key}${separator}${values?.[key] ?? ''}`).join('\n');
}

/** Blank saved values retain their secrets, removing a line removes that key. */
function parseSecrets(raw: string, savedKeys: readonly string[], separator: '=' | ':') {
    const values: Record<string, string | null> = {};
    for (const line of raw.split(/\r?\n/)) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const index = line.indexOf(separator);
        if (index <= 0) return undefined;
        const key = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();
        if (!key) return undefined;
        const savedKey = savedKeys.find(saved =>
            separator === ':' ? saved.toLowerCase() === key.toLowerCase() : saved === key
        );
        values[!value && savedKey ? savedKey : key] = !value && savedKey ? null : value;
    }
    return values;
}

export function openOrganizationMcpDialog(props: OrganizationMcpDialogProps): void {
    openFormDialog({ width: 480, component: <OrganizationMcpDialog {...props} /> });
}

/** Organization settings and Space settings share one write-only credentials editor. */
export function OrganizationMcpDialog(props: OrganizationMcpDialogProps) {
    const { server, localServer, organizationName, onSaveLocal } = props;
    const original = server ?? localServer;
    const { modal } = useModalContext();
    const [name, setName] = useState(original?.name ?? '');
    const [target, setTarget] = useState(() =>
        original?.transport === 'http'
            ? (original.url ?? '')
            : formatCommandLine(original?.command ?? '', original?.args ?? [])
    );
    const [shared, setShared] = useState(Boolean(server || !onSaveLocal || props.shareByDefault));
    const [spaceId, setSpaceId] = useState((server ? server.spaceId : props.spaceId) ?? '');
    const [enabled, setEnabled] = useState(original?.enabled ?? true);
    const [access, setAccess] = useState<ResourceAccessValue>(server?.access ?? { mode: 'all', userIds: [] });
    const savedHeaderNames = server?.headerNames ?? [];
    const savedAuthorization =
        savedHeaderNames.find(isAuthorizationHeader) ?? (server?.hasBearerToken ? 'Authorization' : undefined);
    const savedCustomHeaders = savedHeaderNames.filter(key => !isAuthorizationHeader(key));
    const localAuthorization = bearerAuthorization(localServer?.headers);
    const localStaticAuthorization = Object.entries(localServer?.headers ?? {}).find(([key]) =>
        isAuthorizationHeader(key)
    );
    const localCustomHeaders = Object.fromEntries(
        Object.entries(localServer?.headers ?? {}).filter(([key]) => !isAuthorizationHeader(key))
    );
    const initialHeaders = formatSecrets(server ? savedCustomHeaders : undefined, localCustomHeaders, ': ');
    const initialEnv = formatSecrets(server?.envKeys, localServer?.env, '=');
    const [headersText, setHeadersText] = useState(initialHeaders);
    const [envText, setEnvText] = useState(initialEnv);
    const [token, setToken] = useState(localAuthorization?.token ?? '');
    const [clearToken, setClearToken] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const isHttp = /^https?:\/\//i.test(target.trim());
    const parsedCommand = isHttp ? [] : parseCommandLine(target.trim());
    const parsedHeaders = parseSecrets(headersText, savedCustomHeaders, ':');
    const parsedEnv = parseSecrets(envText, server?.envKeys ?? [], '=');
    const tokenError = /\s/.test(token.trim()) ? m.desktop_settings_mcp_token_spaces() : '';
    const headersError = !parsedHeaders
        ? m.desktop_settings_mcp_format_headers()
        : Object.keys(parsedHeaders).some(isAuthorizationHeader) &&
            (Boolean(token.trim()) || Boolean(savedAuthorization && !clearToken))
          ? m.desktop_settings_mcp_token_or_header()
          : '';
    const envError = !parsedEnv ? m.desktop_settings_mcp_format_env() : '';
    const transportInput = isHttp
        ? { transport: 'http' as const, url: target.trim() }
        : { transport: 'stdio' as const, command: parsedCommand?.[0] ?? '', args: parsedCommand?.slice(1) ?? [] };
    const validation = mcpServerInputSchema.safeParse({ name: name.trim(), ...transportInput });
    const nameCheck = name.trim() ? mcpServerInputSchema.shape.name.safeParse(name.trim()) : undefined;
    const nameError = nameCheck && !nameCheck.success ? nameCheck.error.issues[0]?.message : undefined;
    const targetError =
        !isHttp && target.trim() && parsedCommand === undefined
            ? m.desktop_settings_mcp_close_quotes()
            : target.trim() && !validation.success
              ? validation.error.issues.find(issue => issue.path[0] === (isHttp ? 'url' : 'command'))?.message
              : undefined;
    const valid =
        validation.success && (isHttp ? !tokenError && !headersError : !envError && parsedCommand !== undefined);
    const scopes = [
        { id: '', name: m.org_mcp_all_spaces({ organization: organizationName }) },
        ...(props.spaces ?? []),
    ];
    const submit = async () => {
        if (pending || !valid) return;
        const input: BackendMcpServerInput = {
            name: name.trim(),
            ...transportInput,
            enabled,
            spaceId: spaceId || null,
            access: { mode: access.mode, userIds: access.mode === 'selected' ? access.userIds : [] },
        };
        if (isHttp && (!server || headersText !== initialHeaders || token.trim() || clearToken)) {
            input.headers = { ...parsedHeaders };
            const hasExplicitAuthorization = Object.keys(input.headers).some(isAuthorizationHeader);
            if (token.trim()) input.headers.Authorization = `Bearer ${token.trim()}`;
            else if (savedAuthorization && !clearToken && !hasExplicitAuthorization)
                input.headers[savedAuthorization] = null;
            else if (localStaticAuthorization && !localAuthorization && !clearToken && !hasExplicitAuthorization)
                input.headers[localStaticAuthorization[0]] = localStaticAuthorization[1];
        }
        if (!isHttp && (!server || envText !== initialEnv)) input.env = parsedEnv;
        setPending(true);
        setError('');
        modal.setDismissable(false);
        try {
            if (!shared && onSaveLocal) {
                // Local editors never contain null placeholders, only backend metadata does.
                const localInput: McpServerInput = {
                    ...(localServer && { id: localServer.id }),
                    name: input.name,
                    ...transportInput,
                    enabled,
                    ...(isHttp
                        ? { headers: input.headers as Record<string, string> }
                        : { env: input.env as Record<string, string> }),
                };
                await onSaveLocal(localInput);
            } else await props.onSave(input);
            modal.cancel();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : m.desktop_settings_mcp_save_failed());
        } finally {
            setPending(false);
            modal.setDismissable(true);
        }
    };
    return (
        <DialogLayout
            title={original ? m.desktop_settings_mcp_edit() : m.desktop_settings_mcp_add()}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" isPending={pending} isDisabled={!valid}>
                    {original ? m.common_save() : m.desktop_settings_mcp_add_button()}
                </Button>
            }
        >
            <FormField layout="vertical" isInvalid={Boolean(nameError)}>
                <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_name()}
                    value={name}
                    onChange={setName}
                    maxLength={64}
                    isDisabled={pending}
                    autoFocus
                />
                <FormField.Error>{nameError}</FormField.Error>
            </FormField>
            <FormField layout="vertical" isInvalid={Boolean(targetError)}>
                <FormField.Label>{m.desktop_settings_mcp_target()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_mcp_target()}
                    value={target}
                    onChange={setTarget}
                    placeholder={m.desktop_settings_mcp_target_placeholder()}
                    isDisabled={pending}
                />
                <FormField.Error>{targetError}</FormField.Error>
            </FormField>
            {isHttp ? (
                <>
                    <FormField layout="vertical" isInvalid={Boolean(tokenError)}>
                        <FormField.Label>{m.desktop_settings_copy_bearer_token()}</FormField.Label>
                        <PasswordInput
                            aria-label={m.desktop_settings_copy_bearer_token()}
                            value={token}
                            onChange={setToken}
                            autoComplete="off"
                            placeholder={
                                savedAuthorization || (localStaticAuthorization && !localAuthorization)
                                    ? m.org_mcp_saved_secret()
                                    : undefined
                            }
                            isDisabled={pending}
                        />
                        <FormField.Error>{tokenError}</FormField.Error>
                    </FormField>
                    {(savedAuthorization || (localStaticAuthorization && !localAuthorization)) && (
                        <Checkbox isSelected={clearToken} onChange={setClearToken} isDisabled={pending}>
                            {m.org_mcp_clear_token()}
                        </Checkbox>
                    )}
                    <FormField layout="vertical" isInvalid={Boolean(headersError)}>
                        <FormField.Label>{m.desktop_settings_copy_headers()}</FormField.Label>
                        {savedCustomHeaders.length > 0 && (
                            <FormField.Description>{m.org_mcp_saved_keys_hint()}</FormField.Description>
                        )}
                        <Textarea
                            aria-label={m.desktop_settings_copy_headers()}
                            value={headersText}
                            onChange={setHeadersText}
                            rows={3}
                            placeholder="X-Client-Name: my-app"
                            isDisabled={pending}
                            spellCheck={false}
                        />
                        <FormField.Error>{headersError}</FormField.Error>
                    </FormField>
                </>
            ) : (
                <FormField layout="vertical" isInvalid={Boolean(envError)}>
                    <FormField.Label>{m.desktop_settings_copy_environment_variables()}</FormField.Label>
                    {Boolean(server?.envKeys?.length) && (
                        <FormField.Description>{m.org_mcp_saved_keys_hint()}</FormField.Description>
                    )}
                    <Textarea
                        aria-label={m.desktop_settings_copy_environment_variables()}
                        value={envText}
                        onChange={setEnvText}
                        rows={3}
                        placeholder="API_KEY=your-token"
                        isDisabled={pending}
                    />
                    <FormField.Error>{envError}</FormField.Error>
                </FormField>
            )}
            {onSaveLocal && !server && (
                <FormField layout="vertical">
                    <FormField.Label>{m.org_mcp_sharing()}</FormField.Label>
                    <Select
                        aria-label={m.org_mcp_sharing()}
                        selectedKey={shared ? 'shared' : 'local'}
                        onSelectionChange={(key: unknown) => setShared(key === 'shared')}
                        isDisabled={pending}
                        items={[
                            { id: 'local', name: m.org_mcp_just_me() },
                            { id: 'shared', name: m.org_mcp_share_with({ organization: organizationName }) },
                        ]}
                    >
                        {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                    </Select>
                </FormField>
            )}
            {shared && (
                <>
                    {props.spaceId === undefined && (
                        <FormField layout="vertical">
                            <FormField.Label>{m.org_mcp_scope()}</FormField.Label>
                            <Select
                                aria-label={m.org_mcp_scope()}
                                selectedKey={spaceId}
                                onSelectionChange={(key: unknown) => setSpaceId(String(key ?? ''))}
                                items={scopes}
                                isDisabled={pending}
                            >
                                {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                            </Select>
                        </FormField>
                    )}
                    <ResourceAccessFields
                        teamId={props.teamId}
                        value={access}
                        onChange={setAccess}
                        loadMembers={props.loadMembers}
                        hideOwnerMode
                        isDisabled={pending}
                    />
                    <Switch isSelected={enabled} onChange={setEnabled} isDisabled={pending}>
                        {m.org_mcp_enabled()}
                    </Switch>
                </>
            )}
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
