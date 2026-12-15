const revisions = new WeakMap<object, readonly unknown[]>()

export function sourceNeedsUpdate(source: object, inputs: readonly unknown[], equal?: (a: unknown, b: unknown) => boolean) {
  const last = revisions.get(source)
  if (last && inputs.length === last.length && inputs.every((value, i) => value === last[i] || equal?.(value, last[i]))) return false
  revisions.set(source, inputs)
  return true
}

// Risk paths are display-only XY lines. A complete altitude reanalysis can
// recreate an equivalent slice when only an unrelated leg changed.
export function sameDisplayLine(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((p, i) => p === b[i] || p[0] === b[i][0] && p[1] === b[i][1])
}
