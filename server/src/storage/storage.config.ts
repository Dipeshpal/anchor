import type { R2Options } from './r2-storage.driver';

/**
 * Where files live. `local` keeps the container behaviour (a disk under
 * DATA_DIR); `r2` puts objects in a Cloudflare R2 bucket over S3, which is
 * what a serverless host needs because its filesystem is read-only and
 * per-instance.
 */
export type StorageKind = 'local' | 'r2';

const trimmed = (value: string | undefined) => value?.trim() || undefined;

export function storageKindFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): StorageKind {
  const explicit = trimmed(env.STORAGE_DRIVER)?.toLowerCase();
  if (explicit === 'r2') return 'r2';
  if (explicit === 'local') return 'local';
  // No explicit choice: use R2 as soon as it is fully configured.
  return readR2Options(env) ? 'r2' : 'local';
}

/**
 * All of R2, or null. A half-configured bucket is treated as "not configured"
 * so the app falls back to the local driver instead of failing at boot; the
 * module logs which keys are missing.
 */
export function readR2Options(
  env: NodeJS.ProcessEnv = process.env,
): R2Options | null {
  const accountId = trimmed(env.R2_ACCOUNT_ID);
  const bucket = trimmed(env.R2_BUCKET);
  const accessKeyId = trimmed(env.R2_ACCESS_KEY_ID);
  const secretAccessKey = trimmed(env.R2_SECRET_ACCESS_KEY);
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return null;

  const jurisdiction = trimmed(env.R2_JURISDICTION);
  const host =
    trimmed(env.R2_ENDPOINT_HOST) ??
    `${accountId}${jurisdiction ? `.${jurisdiction}` : ''}.r2.cloudflarestorage.com`;

  const expiresIn = Number(trimmed(env.R2_PRESIGN_EXPIRES_IN) ?? 900);

  return {
    accessKeyId,
    secretAccessKey,
    host,
    bucket,
    // R2 ignores the region but SigV4 requires one; "auto" is its convention.
    region: trimmed(env.R2_REGION) ?? 'auto',
    service: 's3',
    presignExpiresIn: Number.isFinite(expiresIn) ? expiresIn : 900,
  };
}

export function missingR2Keys(env: NodeJS.ProcessEnv = process.env): string[] {
  return ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'].filter(
    (name) => !trimmed(env[name]),
  );
}
