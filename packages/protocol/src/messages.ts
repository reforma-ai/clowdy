import { z } from 'zod';

/** Additive translation metadata; clients keep the adjacent English text for unknown keys. */
export const messageDescriptorSchema = z.object({
    key: z.string().min(1),
    values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});
export type MessageDescriptor = z.infer<typeof messageDescriptorSchema>;

/** Stage 5 adapter supplies the generated catalog lookup, including its active locale. */
export function translateMessage(
    fallback: string,
    descriptor: MessageDescriptor | undefined,
    lookup: (key: string, values: MessageDescriptor['values']) => string | undefined
): string {
    if (!descriptor) return fallback;
    try {
        return lookup(descriptor.key, descriptor.values) ?? fallback;
    } catch {
        return fallback;
    }
}
