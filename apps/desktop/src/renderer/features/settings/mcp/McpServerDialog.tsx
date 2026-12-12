import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { FormField } from '@clowdy/components/FormField';
import { Input, PasswordInput } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { ChevronDown } from '@clowdy/icons/8';
import { type McpServerEntry, type McpServerInput, type McpTransport, mcpServerInputSchema } from '@clowdy/protocol';
import { useState } from 'react';

import { formatCommandLine, parseCommandLine } from '../providers/commandLine';
import { bearerAuthorization, isAuthorizationHeader } from './bearerAuthorization';
import styles from './McpServerDialog.module.css';

const TRANSPORTS: readonly { id: McpTransport; label: string }[] = [
    { id: 'stdio', label: 'Stdio (local process)' },
    { id: 'http', label: 'Streamable HTTP' },
    { id: 'sse', label: 'SSE' },
];

function formatArgs(args: readonly string[] | undefined): string {
    if (!args?.length) return '';
    return formatCommandLine('', args).trimStart();
}

function formatMap(record: Record<string, string> | undefined, separator: '=' | ': '): string {
    if (!record) return '';
    return Object.entries(record)
        .map(([key, value]) => `${key}${separator}${value}`)
        .join('\n');
}

function readHttpFields(headers: Record<string, string> | undefined) {
    const remaining = { ...headers };
    const authorization = bearerAuthorization(headers);
    if (authorization) delete remaining[authorization.name];
    return { bearerToken: authorization?.token ?? '', headersText: formatMap(remaining, ': ') };
}

function parseKeyValueLines(raw: string, mode: 'env' | 'headers'): { values?: Record<string, string>; error?: string } {
    const values: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        const colon = trimmed.indexOf(':');
        const splitAt = mode === 'env' ? eq : colon >= 0 && (eq < 0 || colon < eq) ? colon : eq;
        if (splitAt <= 0) {
            return {
                error: mode === 'env' ? 'Write environment variables as KEY=VALUE' : 'Write headers as Header: Value',
            };
        }
        const key = trimmed.slice(0, splitAt).trim();
        const value = trimmed.slice(splitAt + 1).trimStart();
        if (!key) {
            return {
                error: mode === 'env' ? 'Environment variable name cannot be empty' : 'Header name cannot be empty',
            };
        }
        values[key] = value;
    }
    return { values: Object.keys(values).length > 0 ? values : undefined };
}

export interface McpServerFormProps {
    server?: McpServerEntry;
    projectName?: string;
    onSave: (server: McpServerInput) => Promise<void>;
}

/** Add or edit form for a Clowdy-configured MCP server. */
export function McpServerForm({ server, projectName, onSave }: McpServerFormProps) {
    const { modal } = useModalContext();
    const [name, setName] = useState(server?.name ?? '');
    const [transport, setTransport] = useState<McpTransport>(server?.transport ?? 'stdio');
    const [command, setCommand] = useState(server?.command ?? '');
    const [argsText, setArgsText] = useState(() => formatArgs(server?.args));
    const [envText, setEnvText] = useState(() => formatMap(server?.env, '='));
    const [url, setUrl] = useState(server?.url ?? '');
    const [httpFields, setHttpFields] = useState(() => readHttpFields(server?.headers));
    const [pending, setPending] = useState(false);
    const [submitError, setSubmitError] = useState('');

    const token = httpFields.bearerToken.trim();
    const tokenError = /\s/.test(token) ? 'Enter the token without spaces or a Bearer prefix' : undefined;
    const parsedHeaders = parseKeyValueLines(httpFields.headersText, 'headers');
    const headers = parsedHeaders.values ?? {};
    const headersError =
        parsedHeaders.error ??
        (token && Object.keys(headers).some(isAuthorizationHeader)
            ? 'Use either the Bearer token field or an Authorization header'
            : undefined);
    const authorizationError = tokenError ?? headersError;
    const hasSavedHeaders = Object.keys(server?.headers ?? {}).length > 0;

    const buildCandidate = (): { input?: McpServerInput; error?: string } => {
        if (transport === 'stdio') {
            const parsedArgs = argsText.trim() ? parseCommandLine(argsText) : [];
            if (parsedArgs === undefined) return { error: 'Close the quotation mark in arguments' };
            const parsedEnv = parseKeyValueLines(envText, 'env');
            if (parsedEnv.error) return { error: parsedEnv.error };
            const input: McpServerInput = {
                ...(server && { id: server.id }),
                name,
                transport: 'stdio',
                enabled: server?.enabled ?? true,
                command,
                ...(parsedArgs.length > 0 && { args: parsedArgs }),
                ...(parsedEnv.values && { env: parsedEnv.values }),
            };
            const validated = mcpServerInputSchema.safeParse(input);
            if (!validated.success) {
                return { error: validated.error.issues[0]?.message ?? 'Invalid MCP server configuration' };
            }
            return { input: validated.data };
        }

        if (authorizationError) return { error: authorizationError };
        const input: McpServerInput = {
            ...(server && { id: server.id }),
            name,
            transport,
            enabled: server?.enabled ?? true,
            url,
            headers: token ? { ...headers, Authorization: `Bearer ${token}` } : parsedHeaders.values,
        };
        const validated = mcpServerInputSchema.safeParse(input);
        if (!validated.success) {
            return { error: validated.error.issues[0]?.message ?? 'Invalid MCP server configuration' };
        }
        return { input: validated.data };
    };

    const candidate = buildCandidate();
    const trimmedName = name.trim();
    const nameCheck = trimmedName ? mcpServerInputSchema.shape.name.safeParse(trimmedName) : undefined;
    const nameError = nameCheck && !nameCheck.success ? nameCheck.error.issues[0]?.message : undefined;
    const description = server
        ? projectName
            ? `Changes apply to new sessions in ${projectName}`
            : 'Changes apply to new agent sessions'
        : projectName
          ? `Available to sessions in ${projectName}`
          : 'Available to all agent sessions';

    const submit = async () => {
        if (pending || !candidate.input) return;
        setPending(true);
        setSubmitError('');
        try {
            await onSave(candidate.input);
            modal.cancel();
        } catch (error) {
            setSubmitError(error instanceof Error ? error.message : 'Could not save MCP server');
            setPending(false);
        }
    };

    return (
        <DialogLayout
            title={server ? 'Edit MCP server' : 'Add MCP server'}
            description={description}
            onSubmit={() => void submit()}
            actions={
                <>
                    <Button variant="bordered" isDisabled={pending} onPress={() => modal.cancel()}>
                        Cancel
                    </Button>
                    <Button type="submit" color="primary" isDisabled={!candidate.input} isPending={pending}>
                        {server ? 'Save' : 'Add server'}
                    </Button>
                </>
            }
        >
            <FormField layout="vertical" isInvalid={Boolean(nameError)}>
                <FormField.Label>Name</FormField.Label>
                <Input
                    aria-label="Name"
                    type="text"
                    value={name}
                    onChange={setName}
                    placeholder="filesystem"
                    maxLength={64}
                    autoFocus
                />
                <FormField.Error>{nameError}</FormField.Error>
            </FormField>

            <FormField layout="vertical">
                <FormField.Label>Transport</FormField.Label>
                <Select
                    aria-label="Transport"
                    items={TRANSPORTS}
                    selectedKey={transport}
                    onSelectionChange={(key: unknown) => typeof key === 'string' && setTransport(key as McpTransport)}
                >
                    {item => <ListBoxItem id={item.id} text={item.label} />}
                </Select>
            </FormField>

            {transport === 'stdio' ? (
                <>
                    <FormField layout="vertical">
                        <FormField.Label>Command</FormField.Label>
                        <Input
                            aria-label="Command"
                            type="text"
                            value={command}
                            onChange={setCommand}
                            placeholder="npx"
                            maxLength={2000}
                        />
                    </FormField>
                    <FormField layout="vertical">
                        <FormField.Label>Arguments</FormField.Label>
                        <Input
                            aria-label="Arguments"
                            type="text"
                            value={argsText}
                            onChange={setArgsText}
                            placeholder="-y @modelcontextprotocol/server-filesystem /path"
                        />
                    </FormField>
                    <FormField layout="vertical">
                        <FormField.Label>Environment variables</FormField.Label>
                        <Textarea
                            aria-label="Environment variables"
                            value={envText}
                            onChange={setEnvText}
                            rows={3}
                            placeholder={'API_KEY=your-token\nLOG_LEVEL=info'}
                        />
                    </FormField>
                </>
            ) : (
                <>
                    <FormField layout="vertical">
                        <FormField.Label>URL</FormField.Label>
                        <Input
                            aria-label="URL"
                            type="text"
                            value={url}
                            onChange={setUrl}
                            placeholder="https://mcp.example.com/mcp"
                            maxLength={4000}
                        />
                    </FormField>
                    <Collapsible defaultOpen={hasSavedHeaders}>
                        {({ state }) => (
                            <>
                                <CollapsibleTrigger asChild>
                                    <Button
                                        type="button"
                                        variant="inline"
                                        color="secondary"
                                        size="sm"
                                        className={styles.authorizationTrigger}
                                    >
                                        <ChevronDown
                                            className="chevron next"
                                            aria-expanded={state.isExpanded}
                                            aria-hidden
                                        />
                                        {hasSavedHeaders
                                            ? 'Edit headers or authorization'
                                            : 'Add headers or authorization'}
                                    </Button>
                                </CollapsibleTrigger>
                                {state.isExpanded ? (
                                    <CollapsibleContent className={styles.authorizationFields}>
                                        <FormField layout="vertical" isInvalid={Boolean(tokenError)}>
                                            <FormField.Label>Bearer token</FormField.Label>
                                            <PasswordInput
                                                aria-label="Bearer token"
                                                autoComplete="off"
                                                value={httpFields.bearerToken}
                                                onChange={bearerToken =>
                                                    setHttpFields(fields => ({ ...fields, bearerToken }))
                                                }
                                            />
                                            <FormField.Error>{tokenError}</FormField.Error>
                                        </FormField>
                                        <FormField layout="vertical" isInvalid={Boolean(headersError)}>
                                            <FormField.Label>Headers</FormField.Label>
                                            <Textarea
                                                aria-label="Headers"
                                                value={httpFields.headersText}
                                                onChange={headersText =>
                                                    setHttpFields(fields => ({ ...fields, headersText }))
                                                }
                                                rows={3}
                                                placeholder="X-Client-Name: my-app"
                                                spellCheck={false}
                                            />
                                            <FormField.Error>{headersError}</FormField.Error>
                                        </FormField>
                                    </CollapsibleContent>
                                ) : (
                                    authorizationError && (
                                        <Text
                                            as="div"
                                            variant="sm"
                                            color="danger"
                                            className={styles.authorizationError}
                                        >
                                            {authorizationError}
                                        </Text>
                                    )
                                )}
                            </>
                        )}
                    </Collapsible>
                </>
            )}

            {submitError && (
                <Text color="danger" role="alert">
                    {submitError}
                </Text>
            )}
        </DialogLayout>
    );
}
