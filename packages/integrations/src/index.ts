import type { IntegrationModule } from './module';

export * from './github';
export * from './module';
export * from './registry';

/** The services Cloud always has. One that needs something of the server, as GitHub needs its App, is added where the server starts. */
export const INTEGRATIONS: readonly IntegrationModule[] = [];
