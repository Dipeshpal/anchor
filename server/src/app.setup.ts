import type { ConfigType } from '@nestjs/config';
import type { Response } from 'express';
import { Logger } from '@nestjs/common';
import helmet from 'helmet';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as fs from 'fs';
import { AppConfig, StorageConfig } from './config/configuration';
import {
  PROFILE_IMAGE_CACHE_CONTROL,
  PUBLIC_PROFILES_PREFIX,
} from './config/storage.constants';
import { AppValidationPipe } from './common/pipes/app-validation.pipe';
import { storageKindFromEnv } from './storage/storage.config';

export function setupApp(app: NestExpressApplication): void {
  const appConfig = app.get<ConfigType<typeof AppConfig>>(AppConfig.KEY);
  const storageConfig = app.get<ConfigType<typeof StorageConfig>>(
    StorageConfig.KEY,
  );

  app.useBodyParser('json', { limit: '30mb' });

  app.use(helmet());

  // AI apps that run in a browser read where to sign in from this header.
  const exposedHeaders = ['WWW-Authenticate'];
  app.enableCors(
    appConfig.corsOrigins.length > 0
      ? { origin: appConfig.corsOrigins, exposedHeaders }
      : { exposedHeaders },
  );

  // The local disk only exists on a container. On a serverless host the
  // filesystem is read-only apart from /tmp, so objects live in the storage
  // driver instead and are reached through presigned URLs.
  if (storageKindFromEnv() === 'local') {
    // A read-only filesystem is not a reason to refuse to start: objects are
    // served from the driver, and the upload paths report their own errors.
    const logger = new Logger('Setup');
    for (const dir of [storageConfig.profilesDir, storageConfig.attachmentsDir]) {
      try {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      } catch (error) {
        logger.warn(`Could not create ${dir}: ${String(error)}`);
      }
    }

    // Serve profile images only
    if (fs.existsSync(storageConfig.profilesDir)) {
      app.useStaticAssets(storageConfig.profilesDir, {
        prefix: PUBLIC_PROFILES_PREFIX,
        setHeaders: (res: Response) =>
          res.setHeader('Cache-Control', PROFILE_IMAGE_CACHE_CONTROL),
      });
    }
  }

  app.useGlobalPipes(new AppValidationPipe());
}
