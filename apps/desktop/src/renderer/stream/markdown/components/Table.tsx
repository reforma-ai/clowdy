import { Button } from '@clowdy/components/Button';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { RowsWrap } from '@clowdy/icons/14';
import { useState } from 'react';

import type { ComponentPropsWithoutRef } from 'react';
import type { ExtraProps } from 'streamdown';

export function StreamdownTable({ children }: ComponentPropsWithoutRef<'table'> & ExtraProps) {
    const [wrap, setWrap] = useState(false);

    return (
        <div data-streamdown="table-container">
            <Button
                data-table-wrap
                size="xs"
                variant="ghost"
                color="secondary"
                iconOnly
                aria-label={m.desktop_conversation_wrap_text()}
                tooltip={m.desktop_conversation_wrap_text()}
                isPressed={wrap}
                onPress={() => setWrap(!wrap)}
            >
                <RowsWrap />
            </Button>
            <Scrollable vertical={false} horizontal data-streamdown="table-wrapper">
                <table data-streamdown="table" data-wrap={wrap}>
                    {children}
                </table>
            </Scrollable>
        </div>
    );
}
