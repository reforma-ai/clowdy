import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';

import { useAutomations } from './context';

/** The two lists of the section. */
export function SectionTabs({ page }: { page: 'runs' | 'list' }) {
    const { go } = useAutomations();
    return (
        <ToggleButtonGroup
            size="sm"
            aria-label={m.automations_title()}
            selectedKeys={[page]}
            onSelectionChange={keys => {
                const next = [...keys][0];
                if (next === 'runs' || next === 'list') go({ page: next });
            }}
        >
            <ToggleButtonGroupItem value="runs">{m.automation_runs()}</ToggleButtonGroupItem>
            <ToggleButtonGroupItem value="list">{m.automations_title()}</ToggleButtonGroupItem>
        </ToggleButtonGroup>
    );
}
