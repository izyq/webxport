import type { BlobStore } from './blob-store.js'
import type { ServerConfig } from './config.js'
import type { Db } from './db.js'

export interface RouteDeps {
  readonly db: Db
  readonly config: ServerConfig
  readonly blobs: BlobStore
}
