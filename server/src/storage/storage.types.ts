import type { Readable } from 'node:stream';

/** Injection token for the active storage driver. */
export const STORAGE = Symbol('ANCHOR_STORAGE');

export interface StoredObject {
  body: Readable;
  contentType?: string;
  contentLength?: number;
}

export interface PresignedUpload {
  url: string;
  method: 'PUT';
  /** Headers the browser must send unchanged, or the signature breaks. */
  headers: Record<string, string>;
  expiresIn: number;
}

/**
 * Everything Anchor does with files, behind one interface so the same code
 * runs on a container with a disk and on a serverless host without one.
 *
 * Keys are forward-slash paths such as `attachments/<noteId>/<file>` and
 * `profiles/<file>`; the driver decides what that means physically.
 */
export interface StorageDriver {
  readonly kind: 'local' | 'r2';

  /**
   * True when a browser can upload straight to the backend, which is what
   * makes files bigger than the host's request-body limit possible.
   */
  readonly supportsDirectUpload: boolean;

  put(key: string, data: Buffer, opts?: { contentType?: string }): Promise<void>;
  /** Null when the object is missing. */
  get(key: string): Promise<StoredObject | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Removes every object under a key prefix (a note's attachment folder). */
  deletePrefix(prefix: string): Promise<void>;
  copy(fromKey: string, toKey: string): Promise<void>;

  /** Null when the driver cannot hand out direct uploads. */
  presignUpload(
    key: string,
    opts?: { contentType?: string; expiresIn?: number },
  ): Promise<PresignedUpload | null>;
  /** Null when objects are only reachable through the API. */
  presignDownload(key: string, opts?: { expiresIn?: number }): Promise<string | null>;
}
