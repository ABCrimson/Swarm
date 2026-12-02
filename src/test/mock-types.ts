/**
 * A handler type that keeps method-parameter bivariance. A fake bus or
 * transport hands handlers a partial envelope (`{ payload }`, `{ ts, payload }`)
 * where the real signature types the argument as a full `DomainEvent` or as
 * the caller's generic `T`. The method form makes the typed `vi.mock(import(...))`
 * overload accept such a fake without a cast, while still checking the
 * fake's own parameter and return types against the real export. Wrap the
 * fake in `vi.fn(...)`: a plain arrow with a `LooseHandler` parameter is still
 * rejected (TS2769), while a `Mock` is accepted.
 */
export type LooseHandler<E> = { bivarianceHack(event: E): void }["bivarianceHack"];
