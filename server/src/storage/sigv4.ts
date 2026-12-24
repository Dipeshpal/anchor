import { createHash, createHmac } from 'node:crypto';

/**
 * Minimal AWS Signature V4 for S3-compatible storage (Cloudflare R2).
 *
 * It exists so the server needs no AWS SDK: R2 only needs header signing for
 * the calls Anchor makes and query signing for presigned browser URLs.
 */

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Host only, e.g. <account>.eu.r2.cloudflarestorage.com */
  host: string;
  region: string;
  service: string;
  bucket: string;
}

const sha256Hex = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex');

const hmac = (key: Buffer | string, data: string) =>
  createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding, which is what SigV4 requires (encodeURIComponent leaves !'()* alone). */
const encodeRfc3986 = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const encodePath = (key: string) =>
  key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');

/** `20231224T120000Z` */
const amzDate = (date: Date) =>
  date.toISOString().replace(/[:-]|\.\d{3}/g, '');

const scopeFor = (creds: S3Credentials, day: string) =>
  `${day}/${creds.region}/${creds.service}/aws4_request`;

const signingKey = (creds: S3Credentials, day: string) => {
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, day);
  const kRegion = hmac(kDate, creds.region);
  const kService = hmac(kRegion, creds.service);
  return hmac(kService, 'aws4_request');
};

const objectPath = (creds: S3Credentials, key: string) =>
  `/${creds.bucket}/${encodePath(key)}`;

const canonicalQueryString = (query: Array<[string, string]>) =>
  query
    .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
    .sort()
    .join('&');

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

/**
 * Signs a normal request (PUT, GET, DELETE, HEAD) with an Authorization
 * header. The payload is hashed, so pass the exact body being sent.
 */
export function signRequest(
  creds: S3Credentials,
  method: string,
  key: string,
  opts: {
    body?: Buffer;
    contentType?: string;
    now?: Date;
    /** Extra query parameters that take part in the signature (e.g. a listing). */
    query?: Array<[string, string]>;
  } = {},
): SignedRequest {
  const now = opts.now ?? new Date();
  const stamp = amzDate(now);
  const day = stamp.slice(0, 8);
  const payloadHash = sha256Hex(opts.body ?? '');

  const headers: Record<string, string> = {
    host: creds.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': stamp,
  };
  if (opts.contentType) headers['content-type'] = opts.contentType;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers[name].trim()}\n`)
    .join('');
  const canonicalQuery = canonicalQueryString(opts.query ?? []);
  const canonicalRequest = [
    method,
    objectPath(creds, key),
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames.join(';'),
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    stamp,
    scopeFor(creds, day),
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(creds, day))
    .update(stringToSign)
    .digest('hex');

  return {
    url: `https://${creds.host}${objectPath(creds, key)}${canonicalQuery ? `?${canonicalQuery}` : ''}`,
    headers: {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scopeFor(creds, day)}, ` +
        `SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`,
    },
  };
}

/**
 * Signs a URL the browser can use directly. The signature lives in the query
 * string, so no header has to survive the round trip.
 */
export function presignUrl(
  creds: S3Credentials,
  method: string,
  key: string,
  expiresIn: number,
  opts: { now?: Date } = {},
): string {
  const now = opts.now ?? new Date();
  const stamp = amzDate(now);
  const day = stamp.slice(0, 8);
  const scope = scopeFor(creds, day);

  const query: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${creds.accessKeyId}/${scope}`],
    ['X-Amz-Date', stamp],
    ['X-Amz-Expires', String(expiresIn)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const canonicalQuery = canonicalQueryString(query);

  const canonicalRequest = [
    method,
    objectPath(creds, key),
    canonicalQuery,
    `host:${creds.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    stamp,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(creds, day))
    .update(stringToSign)
    .digest('hex');

  return `https://${creds.host}${objectPath(creds, key)}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
