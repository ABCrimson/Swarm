/** A new v4 UUID without `crypto.randomUUID`, which a page that is no secure context does not have. */
export function makeId(): ReturnType<Crypto["randomUUID"]> {
  const digits = crypto.getRandomValues(new Uint8Array(32)).values();
  const digit = (): number => (digits.next().value ?? 0) % 16;
  const hex = (count: number): string =>
    Array.from({ length: count }, () => digit().toString(16)).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + (digit() % 4)).toString(16)}${hex(3)}-${hex(12)}`;
}

/** A new v4 UUID in any page, also where nothing was filled in at boot. */
export function newId(): string {
  const page: Partial<Crypto> = crypto;
  return page.randomUUID?.() ?? makeId();
}
