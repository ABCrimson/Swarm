/** Whether two objects of one shape hold the same in every part. A function is made anew each time and says nothing. */
export function alike<T extends object>(a: T, b: T): boolean {
  if (a === b) return true;
  const names = Object.keys(a) as (keyof T)[];
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => a[name] === b[name] || typeof a[name] === "function")
  );
}
