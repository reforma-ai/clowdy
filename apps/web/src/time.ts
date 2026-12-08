const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** A moment as people read it, without seconds: `8 Dec 2026, 17:12`. */
export const formatTime = (at: number) => format.format(at);
