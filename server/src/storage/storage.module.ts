import { Global, Logger, Module, type Provider } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { StorageConfig } from '../config/configuration';
import { LocalStorageDriver } from './local-storage.driver';
import { R2StorageDriver } from './r2-storage.driver';
import { missingR2Keys, readR2Options, storageKindFromEnv } from './storage.config';
import { ProfileImageController } from './profile-image.controller';
import { STORAGE, type StorageDriver } from './storage.types';

/**
 * One place that decides where files go, so the notes, profile, import/export
 * and user-deletion paths all move together.
 */
const storageProvider: Provider = {
  provide: STORAGE,
  inject: [StorageConfig.KEY],
  useFactory: (
    storageConfig: ConfigType<typeof StorageConfig>,
  ): StorageDriver => {
    const logger = new Logger('Storage');
    if (storageKindFromEnv() === 'r2') {
      const options = readR2Options();
      if (options) {
        logger.log(`Using R2 bucket ${options.bucket} at ${options.host}`);
        return new R2StorageDriver(options);
      }
      logger.warn(
        `STORAGE_DRIVER asks for R2 but ${missingR2Keys().join(', ')} are missing; falling back to local storage`,
      );
    }
    logger.log(`Using local storage at ${storageConfig.uploadsDir}`);
    return new LocalStorageDriver(storageConfig.uploadsDir);
  },
};

@Global()
@Module({
  controllers: [ProfileImageController],
  providers: [storageProvider],
  exports: [STORAGE],
})
export class StorageModule {}
