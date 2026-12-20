import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import styles from './ClearBrowsingDataDialog.module.css';
import { siteIcons } from './siteIcons';

/** Whether this shell can delete what the browser stored. */
export const canClearBrowsingData = () => typeof window.desktop?.browser?.clearBrowsingData === 'function';

/** Opens the dialog that deletes the cookies and the cached files of the browser. Nothing is offered where the shell cannot do it. */
export function openClearBrowsingData(): void {
    if (!canClearBrowsingData()) return;

    openFormDialog({
        width: 420,
        ariaLabel: m.desktop_connections_clear_browsing_data(),
        component: <ClearBrowsingDataForm />,
    });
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
            toast.success({ message: m.desktop_connections_browsing_data_cleared() });
            modal.cancel();
        } catch {
            toast.error({ message: m.desktop_connections_couldn_t_clear_browsing_data() });
            setPending(false);
        }
    };

    return (
        <DialogLayout
            title={m.desktop_connections_clear_browsing_data()}
            description={m.desktop_connections_deletes_what_the_clowdy_browser_stored_for_all_time()}
            onSubmit={() => void clear()}
            actions={
                <>
                    <Button type="button" variant="ghost" isDisabled={pending} onPress={() => modal.cancel()}>
                        {m.common_cancel()}
                    </Button>
                    <Button type="submit" color="danger" isPending={pending} isDisabled={!cookies && !cache}>
                        {m.desktop_connections_delete_data()}
                    </Button>
                </>
            }
        >
            <div className={styles.options} role="group" aria-label={m.desktop_connections_what_to_delete()}>
                <div className={styles.option}>
                    <Checkbox isSelected={cookies} isDisabled={pending} onChange={setCookies}>
                        {m.desktop_connections_cookies_and_site_data()}
                    </Checkbox>
                    <Text variant="sm" color="secondary" className={styles.hint}>
                        {m.desktop_connections_signs_you_out_of_most_sites()}
                    </Text>
                </div>
                <div className={styles.option}>
                    <Checkbox isSelected={cache} isDisabled={pending} onChange={setCache}>
                        {m.desktop_connections_cached_images_and_files()}
                    </Checkbox>
                    <Text variant="sm" color="secondary" className={styles.hint}>
                        {m.desktop_connections_frees_space_on_this_computer()}
                    </Text>
                </div>
            </div>
        </DialogLayout>
    );
}
