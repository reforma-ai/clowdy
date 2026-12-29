import { convertToMilliseconds } from './date';

/**
 * Asynchronous setTimeout
 */
export function wait(time: number | string): Promise<void>;
export function wait<T extends any[]>(fn: (...args: T) => any, time: number | string, ...args: T): Promise<any>;
export async function wait<T extends any[]>(
    fn: number | string | ((...args: T) => any),
    time: number | string = 0,
    ...args: T
) {
    if (typeof fn !== 'function') {
        time = fn;
        fn = undefined as any;
    }

    if (typeof time === 'string') {
        time = convertToMilliseconds(time as `${number}${'d' | 'h' | 'm'}`);
    }

    const method = !time && typeof setImmediate === 'function' ? setImmediate : setTimeout;

    return new Promise(resolve => {
        method(() => resolve(typeof fn === 'function' ? fn(...args) : null), time);
    });
}
