export interface ClowdyActivity {
    before: string;
    task?: string;
    after?: string;
    threadId?: string;
    details?: string;
    standalone?: true;
}
