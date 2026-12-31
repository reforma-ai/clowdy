export interface DemoChat {
    id: string;
    title: string;
}

/** What the page and the demo in its frame tell each other. */
export type DemoMessage =
    /** `chats` are what `show` can open. */
    | { type: 'clowdy-demo:ready'; chats: DemoChat[] }
    | { type: 'clowdy-demo:theme'; theme: string }
    | { type: 'clowdy-demo:show'; chat: string };
