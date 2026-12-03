/** Clowdy's own text in a message to an agent is set apart from the person's words by a tag of this family (`<clowdy-instruction>`, `<clowdy-system-instruction>`, `<clowdy-conversation-record>`). */
export const CLOWDY_TAG_PREFIX = 'clowdy-';

/** Puts `text` in the tag `<clowdy-<name>>`: Clowdy's own words, not the person's. */
export function clowdyTagged(name: string, text: string): string {
    return `<${CLOWDY_TAG_PREFIX}${name}>${text}</${CLOWDY_TAG_PREFIX}${name}>`;
}
