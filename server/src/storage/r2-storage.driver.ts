import type { Readable } from 'node:stream';
import { Readable as NodeReadable } from 'node:stream';
import { presignUrl, signRequest, type S3Credentials } from './sigv4';
import type {
  PresignedUpload,
  StorageDriver,
  StoredObject,
} from './storage.types';

export interface R2Options extends S3Credentials {
  /** Presigned upload/download lifetime in seconds. */
  presignExpiresIn: number;
}

/**
 * Cloudflare R2 through its S3-compatible API, with no SDK: signing is in
 * ./sigv4.ts and the calls are plain fetch.
 *
 * The bucket stays private. Browsers upload and download through presigned
 * URLs, which is also how a file bigger than the host's request-body limit
 * gets in without passing through a function.
 */
export class R2StorageDriver implements StorageDriver {
  readonly kind = 'r2' as const;
  readonly supportsDirectUpload = true;

  constructor(private readonly options: R2Options) {}

  private async call(
    method: 'GET' | 'PUT' | 'DELETE' | 'HEAD',
    key: string,
    body?: Buffer,
    contentType?: string,
  ): Promise<Response> {
    const { url, headers } = signRequest(this.options, method, key, {
      body,
      contentType,
    });
    return fetch(url, {
      method,
      headers,
      // A Buffer is a Uint8Array at runtime; the DOM types want the view.
      body: body ? new Uint8Array(body) : undefined,
    });
  }

  async put(
    key: string,
    data: Buffer,
    opts?: { contentType?: string },
  ): Promise<void> {
    const response = await this.call(
      'PUT',
      key,
      data,
      opts?.contentType ?? 'application/octet-stream',
    );
    if (!response.ok) {
      throw new Error(
        `R2 put failed for ${key}: ${response.status} ${await response.text()}`,
      );
    }
  }

  async get(key: string): Promise<StoredObject | null> {
    const response = await this.call('GET', key);
    if (response.status === 404) return null;
    if (!response.ok || !response.body) {
      throw new Error(`R2 get failed for ${key}: ${response.status}`);
    }
    return {
      body: NodeReadable.fromWeb(response.body as never) as Readable,
      contentType: response.headers.get('content-type') ?? undefined,
      contentLength: Number(response.headers.get('content-length')) || undefined,
    };
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.call('HEAD', key);
    return response.ok;
  }

  async delete(key: string): Promise<void> {
    const response = await this.call('DELETE', key);
    if (!response.ok && response.status !== 404) {
      throw new Error(`R2 delete failed for ${key}: ${response.status}`);
    }
  }

  /**
   * S3 has no recursive delete; R2 supports a prefix-scoped ListObjectsV2 and
   * a multi-object delete, both of which the bucket token is allowed to use.
   */
  async deletePrefix(prefix: string): Promise<void> {
    const keys = await this.listKeys(prefix);
    for (const key of keys) {
      await this.delete(key);
    }
  }

  async copy(fromKey: string, toKey: string): Promise<void> {
    const source = await this.get(fromKey);
    if (!source) throw new Error(`R2 copy source missing: ${fromKey}`);
    const chunks: Buffer[] = [];
    for await (const chunk of source.body) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    await this.put(toKey, Buffer.concat(chunks), {
      contentType: source.contentType,
    });
  }

  async presignUpload(
    key: string,
    opts?: { contentType?: string; expiresIn?: number },
  ): Promise<PresignedUpload> {
    const expiresIn = opts?.expiresIn ?? this.options.presignExpiresIn;
    return {
      url: presignUrl(this.options, 'PUT', key, expiresIn),
      method: 'PUT',
      // The content type is signed into the URL's host-only signature, so the
      // browser is free to set it; it is recorded with the attachment instead.
      headers: {},
      expiresIn,
    };
  }

  async presignDownload(key: string, opts?: { expiresIn?: number }): Promise<string> {
    return presignUrl(
      this.options,
      'GET',
      key,
      opts?.expiresIn ?? this.options.presignExpiresIn,
    );
  }

  private async listKeys(prefix: string): Promise<string[]> {
    const { url, headers } = signRequest(this.options, 'GET', '', {
      query: [
        ['list-type', '2'],
        ['prefix', prefix],
      ],
    });
    const response = await fetch(url, { headers });
    if (!response.ok) {
      throw new Error(`R2 list failed for ${prefix}: ${response.status}`);
    }
    const xml = await response.text();
    return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) =>
      decodeURIComponent(match[1]),
    );
  }
}
