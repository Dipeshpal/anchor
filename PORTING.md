# Running Anchor on Vercel with Supabase and R2

This is a port, not a configuration change. Anchor is built as one container:
an embedded Postgres, a NestJS API on :3001 and a Next.js app on :3000, with
attachments on a local volume. Vercel runs one build and stateless functions
with a read-only filesystem, so several things have to move.

Status of this branch: the serverless entry, the storage abstraction and its R2
driver are in place, and the attachment, import, export and user-deletion paths
now go through the driver instead of the disk, profile images included. The
large upload path is still on the old code, and nothing has been deployed.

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

1. ~~Switch the file paths to the driver.~~ Done for attachments, import,
   export and user deletion. Keys are `attachments/<noteId>/<storedFilename>`
   and `profiles/<filename>`. Still on the disk: `auth/auth.service.ts`
   (profile images, below).
2. ~~Profile images on R2.~~ Done: profile images are written and deleted
   through the driver, and `ProfileImageController` serves
   `/uploads/profiles/:file` from the driver, so the stored path and the
   markup that uses it are unchanged. A container still answers these from
   the static middleware first.
3. **Large uploads.** The server side is done:
   `POST /api/notes/:noteId/attachments/presign` returns a presigned PUT and the
   storage key, and `POST /api/notes/:noteId/attachments/confirm` records the
   row once the object exists. The web client switches to it above 4 MB and
   keeps the multipart upload below. Still to do: the same for imports (a zip).
4. ~~Cron.~~ Done: `TasksController` exposes the three jobs at
   `/api/tasks/cleanup/{tokens,trash,sync}`, guarded by
   `Authorization: Bearer $CRON_SECRET` (fail closed when the variable is
   unset), and `vercel.json` has a `crons` block for 02:00, 03:00 and 04:00.
   The in-process crons stay for the container; both paths call the same
   service methods. Note Vercel Cron on the free plan runs at most once a day,
   which is what these schedules are.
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

## Serverless notes learned in production

- **Database connections are the binding constraint.** Supabase's session
  pooler allows 15 clients for the whole project, and every warm function
  instance that opens a pool counts against it. `PrismaService` therefore holds
  one connection per instance (`DATABASE_POOL_MAX` overrides), closes idle
  sockets after 10s and gives up connecting after 15s. With more than ~15
  simultaneous instances the app will still see
  `XX000 (EMAXCONNSESSION) max clients reached in session mode`. The fix for
  real load is Supabase's **transaction pooler on port 6543** (client limit in
  the hundreds) with the role's password rotated and `DATABASE_URL` replaced;
  that needs the password owner's agreement, so it is deliberately not done
  here. Single-user traffic is fine on the session pooler.
- **SSE cannot stream from a function.** `/api/sync/events` answers 404 when
  `VERCEL` is set; the client already reads 404 as "this host never pushes" and
  falls back to its five-minute poll. The in-process poke fan-out also assumes
  a single instance, so live push would be wrong even if the stream survived.
- **Validation metadata must be local.** `whitelist: true` plus DTOs built with
  `@nestjs/mapped-types` (`PartialType`/`OmitType`) silently drops every field
  in the bundled build, so a PATCH answers 200 and writes nothing. Update DTOs
  declare their fields and decorators directly.
