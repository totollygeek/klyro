/**
 * Compile-time checks that an answer schema describes the type the server
 * sends: `Assert<Matches<z.infer<typeof schema>, View>>` fails to compile
 * when the two drift apart. Shared by schemas.ts and schemas-actions.ts.
 */
type OptionalKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];
type Flat<T> = { [K in keyof T]: T[K] };
/** Drops readonly and lets an optional field hold undefined, the way zod infers it, all the way down. */
export type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? Flat<{ -readonly [K in Exclude<keyof T, OptionalKeys<T>>]: Mutable<T[K]> } & { -readonly [K in OptionalKeys<T>]?: Mutable<Exclude<T[K], undefined>> | undefined }>
    : T;
export type Matches<S, T> = [Mutable<S>] extends [Mutable<T>] ? ([Mutable<T>] extends [Mutable<S>] ? true : false) : false;
export type Assert<T extends true> = T;
