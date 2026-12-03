import { stat, lstat, readdir, readlink, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { mapLimit } from './performance.mjs'

export async function sourceFingerprint(paths) {
  const rows = [], visited = new Set()
  const visit = async (path, checkLink = false) => {
    if (visited.has(path)) return
    let s
    try {
      s = checkLink ? await lstat(path) : await stat(path)
    } catch (error) {
      rows.push([path, error.code ?? 'unreadable'])
      return
    }
    if (s.isSymbolicLink()) {
      const linkTarget = await readlink(path).catch(() => null)
      rows.push(['link', path, linkTarget, s.ino, s.mtimeMs, s.ctimeMs])
      const resolved = await realpath(path).catch(() => null)
      if (!resolved) {
        rows.push([path, 'dangling'])
        return
      }
      if (visited.has(resolved)) return
      visited.add(resolved)
      s = await stat(path).catch((error) => ({ error }))
      if (s.error) {
        rows.push([path, s.error.code ?? 'unreadable'])
        return
      }
    } else if (!checkLink) {
      const resolved = await realpath(path).catch(() => path)
      if (visited.has(resolved)) return
      visited.add(resolved)
    } else {
      visited.add(path)
    }
    rows.push([path, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.mode])
    if (s.isDirectory()) {
      let entries
      try {
        entries = await readdir(path, { withFileTypes: true })
      } catch (error) {
        rows.push([path, error.code ?? 'unreadable'])
        return
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      const results = await mapLimit(entries, 8, async (entry) => {
        const child = join(path, entry.name)
        if (entry.isSymbolicLink() || entry.isDirectory()) return { descend: true, child }
        try {
          const cs = await stat(child)
          return { descend: false, row: [child, cs.ino, cs.size, cs.mtimeMs, cs.ctimeMs, cs.mode] }
        } catch (error) {
          return { descend: false, row: [child, error.code ?? 'unreadable'] }
        }
      })
      for (const item of results) {
        if (item.descend) await visit(item.child, true)
        else rows.push(item.row)
      }
    }
  }
  for (const path of [...new Set(paths)].sort()) await visit(path, false)
  rows.sort((a, b) => {
    const ka = a[0] === 'link' ? a[1] : a[0]
    const kb = b[0] === 'link' ? b[1] : b[0]
    return ka < kb ? -1 : ka > kb ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  })
  return JSON.stringify(rows)
}

export function createFallbackPoll({ fingerprint, refresh, changed }) {
  let previous, delay = 1000
  const poll = async ({ skipRefresh = false, backoff = true } = {}) => {
    const next = await fingerprint()
    const first = previous === undefined
    const differs = !first && next !== previous
    previous = next
    if (!skipRefresh) await refresh()
    if (differs) { delay = 1000; changed() }
    else if (backoff && !first) delay = Math.min(30000, delay * 2)
    return delay
  }
  poll.reset = () => { delay = 1000 }
  return poll
}
