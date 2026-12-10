import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export interface BlobStore {
  put(workspaceId: string, hash: string, data: Buffer): Promise<string>
  get(objectKey: string): Promise<Buffer>
}

export class FsBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  async put(workspaceId: string, hash: string, data: Buffer): Promise<string> {
    const objectKey = path.posix.join(workspaceId, hash.slice(0, 2), hash)
    const target = path.join(this.root, objectKey)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, data)
    return objectKey
  }

  async get(objectKey: string): Promise<Buffer> {
    return readFile(path.join(this.root, objectKey))
  }
}

export class MemoryBlobStore implements BlobStore {
  private readonly blobs = new Map<string, Buffer>()

  async put(workspaceId: string, hash: string, data: Buffer): Promise<string> {
    const objectKey = `${workspaceId}/${hash}`
    this.blobs.set(objectKey, data)
    return objectKey
  }

  async get(objectKey: string): Promise<Buffer> {
    const blob = this.blobs.get(objectKey)
    if (!blob) throw new Error(`blob not found: ${objectKey}`)
    return blob
  }
}
