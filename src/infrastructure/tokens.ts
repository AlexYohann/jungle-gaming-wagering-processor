/** Nest injection token for the validated AppConfig. */
export const APP_CONFIG = Symbol('APP_CONFIG');

/** Nest injection token for the process-wide MikroORM instance (use `em.fork()` per unit of work). */
export const ORM = Symbol('ORM');
