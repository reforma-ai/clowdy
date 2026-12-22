import { BackendError } from './errors';

export const nameOf = (name: string) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new BackendError('invalid');
    return name.trim();
};
