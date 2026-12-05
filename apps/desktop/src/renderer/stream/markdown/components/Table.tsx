import { Button } from '@clowdy/components/Button';
import { Scrollable } from '@clowdy/components/Scrollable';
import { useState } from 'react';

import type { ComponentPropsWithoutRef } from 'react';
import type { ExtraProps } from 'streamdown';

export function StreamdownTable({ children }: ComponentPropsWithoutRef<'table'> & ExtraProps) {
    const [wrap, setWrap] = useState(false);

    return (
        <div data-streamdown="table-container">
            <div data-table-actions>
                <Button size="xs" variant="ghost" color="secondary" aria-pressed={wrap} onPress={() => setWrap(!wrap)}>
                    Wrap text
                </Button>
            </div>
            <Scrollable vertical={false} horizontal data-streamdown="table-wrapper">
                <table data-streamdown="table" data-wrap={wrap}>
                    {children}
                </table>
            </Scrollable>
        </div>
    );
}
