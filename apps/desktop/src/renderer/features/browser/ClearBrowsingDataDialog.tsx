import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import styles from './ClearBrowsingDataDialog.module.css';
import { siteIcons } from './siteIcons';

/** Whether this shell can delete what the browser stored. */
export const canClearBrowsingData = () => typeof window.desktop?.browser?.clearBrowsingData === 'function';

/** Opens the dialog that deletes the cookies and the cached files of the browser. Nothing is offered where the shell cannot do it. */
export function openClearBrowsingData(): void {
    if (!canClearBrowsingData()) return;

    openFormDialog({ width: 420, ariaLabel: 'Clear browsing data', component: <ClearBrowsingDataForm /> });
}

function ClearBrowsingDataForm() {
    const { modal } = useModalContext();
    const [cookies, setCookies] = useState(true);
    const [cache, setCache] = useState(true);
    const [pending, setPending] = useState(false);

    const clear = async () => {
        const bridge = window.desktop?.browser;
        if (!bridge?.clearBrowsingData || pending || (!cookies && !cache)) return;
        setPending(true);
        try {
            await bridge.clearBrowsingData({ cookies, cache });
            // The icons of the sites that were opened are a cache of those sites.
            if (cache) siteIcons.clear();
            toast.success({ message: 'Browsing data cleared' });
            modal.cancel();
        } catch {
            toast.error({ message: 'Couldn’t clear browsing data' });
            setPending(false);
        }
    };

    return (
        <DialogLayout
            title="Clear browsing data"
            description="Deletes what the Clowdy browser stored, for all time"
            onSubmit={() => void clear()}
            actions={
                <>
                    <Button type="button" variant="ghost" isDisabled={pending} onPress={() => modal.cancel()}>
                        Cancel
                    </Button>
                    <Button type="submit" color="danger" isPending={pending} isDisabled={!cookies && !cache}>
                        Delete data
                    </Button>
                </>
            }
        >
            <div className={styles.options} role="group" aria-label="What to delete">
                <div className={styles.option}>
                    <Checkbox isSelected={cookies} isDisabled={pending} onChange={setCookies}>
                        Cookies and site data
                    </Checkbox>
                    <Text variant="sm" color="secondary" className={styles.hint}>
                        Signs you out of most sites
                    </Text>
                </div>
                <div className={styles.option}>
                    <Checkbox isSelected={cache} isDisabled={pending} onChange={setCache}>
                        Cached images and files
                    </Checkbox>
                    <Text variant="sm" color="secondary" className={styles.hint}>
                        Frees space on this computer
                    </Text>
                </div>
            </div>
        </DialogLayout>
    );
}
