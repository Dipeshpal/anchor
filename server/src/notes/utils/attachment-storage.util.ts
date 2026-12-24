import { BadRequestException, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import * as path from 'path';
import { AttachmentType } from 'src/generated/prisma/enums';
import {
  ATTACHMENT_ALLOWED_MIME_TYPES,
  ATTACHMENT_MAX_FILE_SIZE,
} from '../constants/notes.constants';
import { coded } from '../../common/errors/coded';
import { ErrorCode } from '../../common/errors/error-code';
import type { StorageDriver } from '../../storage/storage.types';

const NOTE_FOLDER_NAME = /^[\w-]+$/;
const ATTACHMENTS_PREFIX = 'attachments';

/** Throws for an id that could point outside the attachments prefix. */
export function noteAttachmentPrefix(noteId: string): string {
  if (!NOTE_FOLDER_NAME.test(noteId)) {
    throw coded(
      new BadRequestException('Invalid note id'),
      ErrorCode.NOTE_ID_INVALID,
    );
  }
  return `${ATTACHMENTS_PREFIX}/${noteId}`;
}

export function noteAttachmentKey(
  noteId: string,
  storedFilename: string,
): string {
  return `${noteAttachmentPrefix(noteId)}/${storedFilename}`;
}

/** Never throws; a failure is logged. */
export async function removeNoteAttachmentDir(
  storage: StorageDriver,
  noteId: string,
  logger: Logger,
): Promise<void> {
  try {
    await storage.deletePrefix(noteAttachmentPrefix(noteId));
  } catch (error) {
    logger.error(
      `Failed to delete the attachments of note ${noteId}: ${String(error)}`,
    );
  }
}

/** Never throws; a failure is logged. */
export async function deleteStorageObject(
  storage: StorageDriver,
  key: string,
  logger: Logger,
): Promise<void> {
  try {
    await storage.delete(key);
  } catch (error) {
    logger.error(`Failed to delete stored object ${key}: ${String(error)}`);
  }
}

export function assertValidAttachmentFile(file?: Express.Multer.File): void {
  if (!file) {
    throw coded(
      new BadRequestException('No file provided'),
      ErrorCode.FILE_MISSING,
    );
  }
  if (!ATTACHMENT_ALLOWED_MIME_TYPES.has(file.mimetype)) {
    throw coded(
      new BadRequestException(`File type ${file.mimetype} is not allowed`),
      ErrorCode.FILE_TYPE_NOT_ALLOWED,
      { type: file.mimetype },
    );
  }
  if (file.size > ATTACHMENT_MAX_FILE_SIZE) {
    throw coded(
      new BadRequestException(
        `File size exceeds ${ATTACHMENT_MAX_FILE_SIZE / 1024 / 1024}MB limit`,
      ),
      ErrorCode.FILE_TOO_LARGE,
      { limitMb: ATTACHMENT_MAX_FILE_SIZE / 1024 / 1024 },
    );
  }
}

/**
 * The same checks as assertValidAttachmentFile, for a file that is going
 * straight to the bucket and never passes through the API as a multipart body.
 */
export function assertValidAttachmentRequest(
  mimeType: string,
  size: number,
): void {
  if (!ATTACHMENT_ALLOWED_MIME_TYPES.has(mimeType)) {
    throw coded(
      new BadRequestException(`File type ${mimeType} is not allowed`),
      ErrorCode.FILE_TYPE_NOT_ALLOWED,
      { type: mimeType },
    );
  }
  if (size > ATTACHMENT_MAX_FILE_SIZE) {
    throw coded(
      new BadRequestException(
        `File size exceeds ${ATTACHMENT_MAX_FILE_SIZE / 1024 / 1024}MB limit`,
      ),
      ErrorCode.FILE_TOO_LARGE,
      { limitMb: ATTACHMENT_MAX_FILE_SIZE / 1024 / 1024 },
    );
  }
}

export function attachmentTypeForMime(mimeType: string): AttachmentType {
  return mimeType.startsWith('image/')
    ? AttachmentType.image
    : AttachmentType.audio;
}

export const newStoredFilename = (name: string) =>
  `${crypto.randomUUID()}-${Date.now()}${path.extname(name).toLowerCase()}`;

export interface StoredAttachment {
  storedFilename: string;
  key: string;
}

export async function writeAttachmentFile(
  storage: StorageDriver,
  noteId: string,
  originalName: string,
  data: Buffer,
  contentType?: string,
): Promise<StoredAttachment> {
  const storedFilename = newStoredFilename(originalName);
  const key = noteAttachmentKey(noteId, storedFilename);
  await storage.put(key, data, { contentType });
  return { storedFilename, key };
}

/** Throws when the original object is missing. */
export async function copyAttachmentFile(
  storage: StorageDriver,
  fromNoteId: string,
  storedFilename: string,
  toNoteId: string,
  contentType?: string,
): Promise<StoredAttachment> {
  const copiedFilename = newStoredFilename(storedFilename);
  const key = noteAttachmentKey(toNoteId, copiedFilename);
  const source = await storage.get(
    noteAttachmentKey(fromNoteId, storedFilename),
  );
  if (!source) {
    const missing: NodeJS.ErrnoException = new Error(
      `Attachment object missing: ${storedFilename}`,
    );
    missing.code = 'ENOENT';
    throw missing;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of source.body) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  await storage.put(key, Buffer.concat(chunks), {
    contentType: contentType ?? source.contentType,
  });
  return { storedFilename: copiedFilename, key };
}

export const isFileMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === 'ENOENT';
