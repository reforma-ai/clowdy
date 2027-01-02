import type { IntegrationModule } from './module';

export * from './module';
export * from './registry';

/** The services Cloud is built with. A new one is a module of this package and a line here, and nothing else changes. */
export const INTEGRATIONS: readonly IntegrationModule[] = [];
