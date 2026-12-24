import {
  Controller,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { PROFILE_IMAGE_CACHE_CONTROL } from '../config/storage.constants';
import { SkipProtocolGate } from '../common/protocol/skip-protocol-gate.decorator';
import { STORAGE, type StorageDriver } from './storage.types';

const FILE_NAME = /^[\w.-]+$/;

/**
 * Serves profile images out of the storage driver.
 *
 * A container answers these from the static middleware on the same path; a
 * serverless host has no disk to serve from, so the image comes out of the
 * bucket. Keeping the URL shape means the value stored in the database and
 * the markup that renders it do not change.
 */
@Controller('uploads/profiles')
@SkipProtocolGate()
export class ProfileImageController {
  constructor(@Inject(STORAGE) private readonly storage: StorageDriver) {}

  @Get(':file')
  @Header('Cache-Control', PROFILE_IMAGE_CACHE_CONTROL)
  async serve(
    @Param('file') file: string,
    @Res() response: Response,
  ): Promise<void> {
    if (!FILE_NAME.test(file)) {
      throw new NotFoundException();
    }
    const object = await this.storage.get(`profiles/${file}`);
    if (!object) {
      throw new NotFoundException();
    }
    if (object.contentType) {
      response.setHeader('Content-Type', object.contentType);
    }
    if (object.contentLength) {
      response.setHeader('Content-Length', String(object.contentLength));
    }
    object.body.pipe(response);
  }
}
