import { toast } from '@clowdy/components/Toast';

/** Copies a text to the clipboard and says so with the app's own toast, as the menus' `Copy path` does (`openEffects.copy`); a refusal says that. `done` is what the toast says on success. */
export function copyWithConfirmation(text: string, done: string): void {
    navigator.clipboard.writeText(text).then(
        () => toast.success({ message: done }),
        () => toast.error({ message: "Couldn't copy it" })
    );
}
