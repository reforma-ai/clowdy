import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import * as m from '@clowdy/i18n/messages';
import { MAX_SERVER_INPUT_LENGTH } from '@clowdy/protocol';
import { useState } from 'react';

import type { ServerInputPrompt, ServerInputSubmission } from '@clowdy/protocol';

export function askServerInputs(name: string, prompt: ServerInputPrompt): Promise<ServerInputSubmission | undefined> {
    return new Promise(resolve => {
        let submission: ServerInputSubmission | undefined;
        openFormDialog({
            width: 440,
            layer: 'confirm',
            ariaLabel: name,
            component: (
                <ServerInputDialog
                    name={name}
                    prompt={prompt}
                    submit={value => {
                        submission = value;
                    }}
                />
            ),
            onClose: () => resolve(submission),
        });
    });
}

function ServerInputDialog({
    name,
    prompt,
    submit,
}: {
    name: string;
    prompt: ServerInputPrompt;
    submit: (input: ServerInputSubmission) => void;
}) {
    const { modal } = useModalContext();
    const [values, setValues] = useState<Record<string, string>>(() =>
        Object.fromEntries(prompt.fields.map(field => [field.id, field.default ?? '']))
    );
    const ready = prompt.fields.every(field => values[field.id].trim() !== '');

    return (
        <DialogLayout
            title={name}
            onSubmit={() => {
                if (!ready) return;

                submit({ revision: prompt.revision, values });
                modal.close();
            }}
            actions={
                <>
                    <Button variant="ghost" onPress={() => modal.close()}>
                        {m.common_cancel()}
                    </Button>
                    <Button type="submit" variant="filled" color="primary" isDisabled={!ready}>
                        {m.desktop_workspace_run_command()}
                    </Button>
                </>
            }
        >
            <Box gap="md">
                {prompt.fields.map((field, index) => (
                    <FormField key={field.id}>
                        <FormField.Label>{field.label}</FormField.Label>
                        <Input
                            type="text"
                            value={values[field.id]}
                            maxLength={MAX_SERVER_INPUT_LENGTH}
                            autoFocus={index === 0}
                            onChange={value => setValues(current => ({ ...current, [field.id]: value }))}
                        />
                    </FormField>
                ))}
            </Box>
        </DialogLayout>
    );
}
