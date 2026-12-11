/**
 * Errors an owner action raises when it will not do what was asked, so the
 * web server answers them as refusals, not failures: `Refusal` when the state
 * forbids it now (409), `InvalidRequest` when what was asked cannot be done at
 * all (400). The CLI prints their message like any other error.
 */
export class Refusal extends Error {}

export class InvalidRequest extends Error {}
