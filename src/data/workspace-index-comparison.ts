interface IndexEntry {
  readonly path: string
  readonly kind: string
}

interface NodeLike {
  readonly path: string
}

export function sameMarkerBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false

  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }

  return true
}

export function folderIndexGap<Node extends NodeLike>(
  entries: readonly IndexEntry[],
  children: readonly Node[],
  lookup: (path: string) => Node | null | undefined,
  kindOf: (node: Node) => 'file' | 'folder' | undefined,
): 'missing' | 'extra' | 'entry' | null {
  const remaining = new Set(children)

  if (remaining.size < entries.length) return 'missing'
  if (remaining.size > entries.length) return 'extra'

  for (const entry of entries) {
    const node = lookup(entry.path)
    if (!node || node.path !== entry.path || !remaining.delete(node) || kindOf(node) !== entry.kind) {
      return 'entry'
    }
  }

  return null
}

export function sameStagingEntries(a: readonly IndexEntry[], b: readonly IndexEntry[]): boolean {
  if (a.length !== b.length) return false

  const counts = new Map<string, Map<string, number>>()

  for (const { path, kind } of a) {
    let kinds = counts.get(path)

    if (!kinds) {
      kinds = new Map()
      counts.set(path, kinds)
    }

    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }

  for (const { path, kind } of b) {
    const kinds = counts.get(path)
    if (!kinds) return false

    const count = kinds.get(kind)
    if (!count) return false

    kinds.set(kind, count - 1)
  }

  return true
}
