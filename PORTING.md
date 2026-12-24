# Running Anchor on Vercel with Supabase and R2

This is a port, not a configuration change. Anchor is built as one container:
an embedded Postgres, a NestJS API on :3001 and a Next.js app on :3000, with
attachments on a local volume. Vercel runs one build and stateless functions
with a read-only filesystem, so several things have to move.

Status of this branch: the serverless entry, the storage abstraction and its R2
driver are in place. The services that touch files are not switched over yet,
and nothing has been deployed.

## What blocks a plain deployment

1. **Two processes in one image.** `docker/docker-entrypoint.sh` starts
   Postgres, runs migrations, then runs the API and the web app side by side.
   On Vercel the web app and the API are separate deployments; the web app
   keeps calling relative `/api/*` because `web/next.config.ts` rewrites those
   to `SERVER_URL`, which becomes the API deployment's URL.
2. **Embedded Postgres and boot-time migrations.** Neither exists on Vercel.
   The API takes `DATABASE_URL` instead and migrations are applied out of band
   (`prisma migrate deploy` against the pooler, or the SQL editor once).
3. **Local disk for uploads.** `app.setup.ts` creates `DATA_DIR/uploads` at
   boot and serves profile images from it; attachments, imports, exports and
   user deletion all read and write files under that directory. Serverless has
   no persistent disk, so these paths move to the storage driver.
4. **Request body limit.** Vercel accepts 4.5 MB per function request (20 MiB
   only with fluid compute in public beta). Anchor allows 50 MB attachments and
   a 30 MB JSON body, so big files must go straight from the browser to the
   bucket with a presigned PUT.
5. **Cron.** Three daily jobs live in `server/src/tasks/tasks.service.ts` as
   in-process `@nestjs/schedule` crons. They need Vercel Cron hitting routes,
   or `pg_cron` inside Postgres.
6. **Live sync.** `/api/sync/events` is an SSE stream. On serverless each
   request is its own instance and streams are time-limited, so push degrades
   to the 5-minute polling fallback already in `web/features/sync/use-sync.ts`.
7. **OIDC state.** `oidc-state.service.ts` keeps state in memory, so a
   multi-instance deployment breaks an OIDC round trip. Leave OIDC off, or move
   the state to Postgres first.

## What this branch adds

- `server/api/index.ts` - Vercel entry point. Builds the Nest container on top
  of a bare Express app and hands requests to it; no `listen`, container reused
  while the instance is warm.
- `server/vercel.json` - function config for `api/index.ts`, Prisma client
  generated at build time, everything rewritten into the function.
- `server/src/storage/` - the storage abstraction:
  - `storage.types.ts` - the `StorageDriver` interface (`put`, `get`, `exists`,
    `delete`, `deletePrefix`, `copy`, `presignUpload`, `presignDownload`).
  - `local-storage.driver.ts` - today's disk behaviour, unchanged.
  - `r2-storage.driver.ts` - R2 over its S3 API, no SDK.
  - `sigv4.ts` - AWS Signature V4, header signing and presigned URLs, so no
    dependency and no lockfile churn.
  - `storage.config.ts` / `storage.module.ts` - picks the driver from env and
    falls back to local storage when R2 is not fully configured.
- `app.setup.ts` - only creates the local directories and serves profile
  images when the local driver is active.
- `app.module.ts` - registers `StorageModule`.

## Environment

Local driver (default, what the container does today):

```
DATA_DIR=/data
DATABASE_URL=postgresql://user:pass@host:5432/db?schema=anchor
JWT_SECRET=<32+ chars>
APP_URL=https://<web deployment>
```

R2 driver:

```
STORAGE_DRIVER=r2
R2_ACCOUNT_ID=<cloudflare account id>
R2_BUCKET=anchor-attachments
R2_ACCESS_KEY_ID=<scoped token access key>
R2_SECRET_ACCESS_KEY=<scoped token secret>
R2_JURISDICTION=eu          # bucket is in the EU jurisdiction
R2_PRESIGN_EXPIRES_IN=900
```

`R2_JURISDICTION` builds the jurisdiction-specific host
`<account>.eu.r2.cloudflarestorage.com`; without it the default host is used,
which does not serve an EU-jurisdiction bucket.

## Remaining work, in order

1. **Switch the file paths to the driver.** Replace direct `fs` use in
   `notes/utils/attachment-storage.util.ts`, `notes/services/note-attachments.service.ts`,
   `auth/auth.service.ts` (profile images), `import-export/import.service.ts`,
   `import-export/export.service.ts` and `users/user-deletion.service.ts`.
   Keys: `attachments/<noteId>/<storedFilename>` and `profiles/<filename>`.
2. **Profile images on R2.** `/uploads/profiles/*` is served by
   `useStaticAssets`, which does not exist on R2. Either redirect those paths to
   a short-lived presigned URL or store a public base URL in the user record.
3. **Large uploads.** Add `POST /api/notes/:noteId/attachments/presign` (returns
   the presigned PUT plus the storage key) and a confirm endpoint that records
   the `NoteAttachment` row from the key, the size and the mime type. In the web
   client, use that path when a file is bigger than 4 MB and keep the current
   multipart upload below it. Same idea for imports (a zip) and exports.
4. **Cron.** Add one route per job and a `crons` block in `vercel.json`, or move
   the three jobs into `pg_cron` on Supabase. Vercel Cron on the free plan runs
   at most once a day, which matches the current schedules.
5. **Trim the request body limits** for the serverless deployment: keep the
   4.5 MB cap on the multipart route and send bigger files through presigning.
6. **Check the function bundle size.** `@vercel/node` bundles `api/index.ts`;
   the Prisma client is generated into `src/generated/prisma`, and
   `includeFiles` is set for it. If the bundle comes near the 250 MB limit, the
   fix is a narrower Prisma engine target, not a bigger limit.
7. **Node version.** The image and CI use Node 26. Vercel's supported Node
   versions are set per project; pin the closest supported version and re-run
   the server tests.

## Deliberate limits of this port

- The Docker path stays first class: with no R2 variables set, everything runs
  exactly as upstream.
- The branch is a fork, so upstream releases have to be merged in; the port
  touches `app.setup.ts`, `app.module.ts` and later the six file-touching
  services, which are the files most likely to conflict.
