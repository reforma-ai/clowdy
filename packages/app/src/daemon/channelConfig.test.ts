import { BACKEND_PROTOCOL_VERSION, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { resolveChannelConfig } from './channelConfig';

describe('channel configuration', () => {
    it.each([
        [{}, 'local', true, false, PROTOCOL_HEADER, PROTOCOL_VERSION],
        [{ isLocal: false }, 'desktop-proxy', false, false, PROTOCOL_HEADER, PROTOCOL_VERSION],
        [{ backendTunnel: true }, 'cloud-web', false, true, 'x-clowdy-backend-protocol', BACKEND_PROTOCOL_VERSION],
    ] as const)('normalizes legacy channel options %j', (options, kind, local, authenticated, header, version) => {
        expect(resolveChannelConfig(options)).toEqual({
            kind,
            capabilities: {
                localFilesystem: local,
                localClientTrust: local,
                healthRequiresAuth: authenticated,
                protocolHeader: header,
                protocolVersion: version,
            },
        });
    });
});
