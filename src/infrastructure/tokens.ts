/** Nest injection token for the validated AppConfig. */
export const APP_CONFIG = Symbol('APP_CONFIG');

/** Nest injection token for the process-wide MikroORM instance (use `em.fork()` per unit of work). */
export const ORM = Symbol('ORM');

/** Application ports (implemented in infrastructure, injected into the use cases). */
export const UNIT_OF_WORK = Symbol('UNIT_OF_WORK');
export const CLOCK = Symbol('CLOCK');
export const ID_GENERATOR = Symbol('ID_GENERATOR');
export const APP_LOGGER = Symbol('APP_LOGGER');
export const APP_METRICS = Symbol('APP_METRICS');
export const PROVIDER_IDENTITY = Symbol('PROVIDER_IDENTITY');
