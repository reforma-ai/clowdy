/** The icons of the scenario's repositories. */

/** The real mark, as Reforma has it on its own pages. The other icons are made up. */
export const REFORMA_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 22 22" fill="#D97348"><path d="M3.9 10.2a3.9 3.9 0 1 1 0 7.8 3.9 3.9 0 0 1 0-7.8Z"/><path d="M10.2 10.2A7.8 7.8 0 0 1 18 18h-7.8Z"/><path d="M0 0h7.8v7.8H0Z"/><path d="M10.2 0h3.9a3.9 3.9 0 0 1 0 7.8h-3.9Z"/></svg>';

const tile = (from: string, to: string, mark: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#g)"/>${mark}</svg>`;

export const ORBIT_ICON = tile(
    '#7c6cf6',
    '#4f3fd1',
    '<circle cx="32" cy="32" r="8" fill="#fff"/><ellipse cx="32" cy="32" rx="22" ry="10" fill="none" stroke="#fff" stroke-width="3.5" transform="rotate(-28 32 32)"/>'
);
export const STORE_ICON = tile(
    '#ffb25b',
    '#f2742c',
    '<path d="M18 25h28l-3 22a3 3 0 0 1-3 3H24a3 3 0 0 1-3-3z" fill="#fff"/><path d="M25 28v-5a7 7 0 0 1 14 0v5" fill="none" stroke="#fff" stroke-width="3.5"/>'
);
export const TIDE_ICON = tile(
    '#38c6d9',
    '#1179a8',
    '<path d="M12 38c7 0 7-6 13-6s7 6 14 6 7-6 13-6M12 27c7 0 7-6 13-6s7 6 14 6 7-6 13-6" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/>'
);
export const HOME_ICON = tile(
    '#5ccf8b',
    '#22945a',
    '<path d="M16 32 32 18l16 14v14a2 2 0 0 1-2 2H18a2 2 0 0 1-2-2z" fill="#fff"/>'
);
