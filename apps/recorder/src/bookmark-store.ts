import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

export interface Bookmark {
  readonly url: string
  readonly title: string
}

function bookmarksPath(): string {
  return path.join(app.getPath('userData'), 'bookmarks.json')
}

export function readBookmarks(): Bookmark[] {
  try {
    const data: unknown = JSON.parse(readFileSync(bookmarksPath(), 'utf8'))
    if (!Array.isArray(data)) return []
    return data.filter((entry: unknown): entry is Bookmark => (
      entry !== null && typeof entry === 'object' &&
      'title' in entry && typeof entry.title === 'string' &&
      'url' in entry && typeof entry.url === 'string' &&
      /^https?:\/\//i.test(entry.url) && URL.canParse(entry.url)
    ))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[webxport] 读取收藏夹失败', error)
    }
    return []
  }
}

export function writeBookmarks(bookmarks: readonly Bookmark[]): void {
  const file = bookmarksPath()
  const temporary = `${file}.tmp`
  writeFileSync(temporary, JSON.stringify(bookmarks, null, 2), { mode: 0o600 })
  renameSync(temporary, file)
}
