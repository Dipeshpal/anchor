import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NoteAttachment, Prisma } from 'src/generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NoteAccessService } from './note-access.service';
import {
  SyncEmitterService,
  attachmentsEmissions,
  noteEmissions,
} from '../../sync/sync-emitter.service';
import { NoteSharePermission } from 'src/generated/prisma/enums';
import { StorageConfig } from '../../config/configuration';
import { STORAGE, type StorageDriver } from '../../storage/storage.types';
import { deleteFileIfExists } from '../../common/utils/file-system.util';
import {
  assertValidAttachmentFile,
  assertValidAttachmentRequest,
  newStoredFilename,
  attachmentTypeForMime,
  copyAttachmentFile,
  deleteStorageObject,
  noteAttachmentKey,
  noteAttachmentPrefix,
  type StoredAttachment,
  isFileMissing,
  removeNoteAttachmentDir,
  writeAttachmentFile,
} from '../utils/attachment-storage.util';
import { toAttachmentResponse } from '../dto/attachment-response.dto';
import { CopyAttachmentDto } from '../dto/copy-attachment.dto';
import { PresignAttachmentDto } from '../dto/presign-attachment.dto';
import { ConfirmAttachmentDto } from '../dto/confirm-attachment.dto';
import { coded } from '../../common/errors/coded';
import { ErrorCode } from '../../common/errors/error-code';

@Injectable()
export class NoteAttachmentsService {
  private readonly logger = new Logger(NoteAttachmentsService.name);

  constructor(
    private prisma: PrismaService,
    private noteAccessService: NoteAccessService,
    private syncEmitter: SyncEmitterService,
    @Inject(StorageConfig.KEY)
    private storageConfig: ConfigType<typeof StorageConfig>,
    @Inject(STORAGE)
    private readonly storage: StorageDriver,
  ) {}


  private async emitAttachmentChange(
    tx: Prisma.TransactionClient,
    noteId: string,
  ): Promise<void> {
    await tx.note.update({
      where: { id: noteId },
      data: { updatedAt: new Date() },
    });
    const recipients = await this.syncEmitter.noteRecipients(tx, noteId);
    await this.syncEmitter.emit(tx, [
      ...noteEmissions(recipients, noteId),
      ...attachmentsEmissions(recipients, noteId),
    ]);
  }

  private attachmentKey(noteId: string, storedFilename: string): string {
    return noteAttachmentKey(noteId, storedFilename);
  }

  async upload(userId: string, noteId: string, file: Express.Multer.File) {
    await this.noteAccessService.ensureNoteAccess(
      userId,
      noteId,
      NoteSharePermission.editor,
    );
    await this.noteAccessService.ensureNoteIsActive(noteId);

    assertValidAttachmentFile(file);

    let stored: StoredAttachment | null = null;
    try {
      stored = await writeAttachmentFile(
        this.storage,
        noteId,
        file.originalname,
        file.buffer,
        file.mimetype,
      );

      return await this.createAttachmentRow(userId, noteId, {
        storedFilename: stored.storedFilename,
        originalFilename: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
      });
    } catch {
      if (stored) {
        await deleteStorageObject(this.storage, stored.key, this.logger);
      }
      throw coded(
        new BadRequestException('Failed to upload attachment'),
        ErrorCode.ATTACHMENT_UPLOAD_FAILED,
      );
    }
  }

  /**
   * The row for a file that is already in storage, at position 0.
   * Shared by the multipart upload and the direct-to-bucket upload.
   */
  private async createAttachmentRow(
    userId: string,
    noteId: string,
    file: {
      storedFilename: string;
      originalFilename: string;
      mimeType: string;
      size: number;
    },
  ) {
    const attachment = await this.prisma.$transaction(async (tx) => {
      // Shift all existing attachments down to make room at position 0
      await tx.noteAttachment.updateMany({
        where: { noteId },
        data: { position: { increment: 1 } },
      });

      const created = await tx.noteAttachment.create({
        data: {
          noteId,
          uploadedByUserId: userId,
          type: attachmentTypeForMime(file.mimeType),
          originalFilename: file.originalFilename,
          storedFilename: file.storedFilename,
          mimeType: file.mimeType,
          fileSize: file.size,
          position: 0,
        },
      });

      await this.emitAttachmentChange(tx, noteId);

      return created;
    });

    return toAttachmentResponse(attachment);
  }

  /**
   * Hands the browser a presigned PUT for a file too big to pass through the
   * API, which is every file over the host's request-body limit.
   */
  async presignUpload(
    userId: string,
    noteId: string,
    dto: PresignAttachmentDto,
  ) {
    await this.noteAccessService.ensureNoteAccess(
      userId,
      noteId,
      NoteSharePermission.editor,
    );
    await this.noteAccessService.ensureNoteIsActive(noteId);

    assertValidAttachmentRequest(dto.mimeType, dto.size);

    const storedFilename = newStoredFilename(dto.filename);
    const key = noteAttachmentKey(noteId, storedFilename);
    const upload = await this.storage.presignUpload(key, {
      contentType: dto.mimeType,
    });
    if (!upload) {
      throw coded(
        new BadRequestException(
          'This server does not accept direct uploads; send the file to the upload endpoint instead',
        ),
        ErrorCode.ATTACHMENT_UPLOAD_FAILED,
      );
    }

    return {
      key,
      url: upload.url,
      method: upload.method,
      headers: upload.headers,
      expiresIn: upload.expiresIn,
    };
  }

  /** Records an attachment whose file the browser already put in storage. */
  async confirmUpload(
    userId: string,
    noteId: string,
    dto: ConfirmAttachmentDto,
  ) {
    await this.noteAccessService.ensureNoteAccess(
      userId,
      noteId,
      NoteSharePermission.editor,
    );
    await this.noteAccessService.ensureNoteIsActive(noteId);

    assertValidAttachmentRequest(dto.mimeType, dto.size);

    const prefix = `${noteAttachmentPrefix(noteId)}/`;
    if (!dto.key.startsWith(prefix)) {
      throw coded(
        new BadRequestException('Invalid attachment key'),
        ErrorCode.ATTACHMENT_NOT_FOUND,
      );
    }
    const storedFilename = dto.key.slice(prefix.length);
    if (!/^[\w.-]+$/.test(storedFilename)) {
      throw coded(
        new BadRequestException('Invalid attachment key'),
        ErrorCode.ATTACHMENT_NOT_FOUND,
      );
    }
    if (!(await this.storage.exists(dto.key))) {
      throw coded(
        new BadRequestException('The file was not uploaded'),
        ErrorCode.ATTACHMENT_NOT_FOUND,
      );
    }

    return this.createAttachmentRow(userId, noteId, {
      storedFilename,
      originalFilename: dto.filename,
      mimeType: dto.mimeType,
      size: dto.size,
    });
  }

  /** Copies an attachment of any note the user can open into a note they can edit. */
  async copy(userId: string, noteId: string, dto: CopyAttachmentDto) {
    await this.noteAccessService.ensureNoteAccess(
      userId,
      noteId,
      NoteSharePermission.editor,
    );
    await this.noteAccessService.ensureNoteIsActive(noteId);

    if (dto.id) {
      const existing = await this.prisma.noteAttachment.findUnique({
        where: { id: dto.id },
      });
      if (existing?.noteId === noteId) return toAttachmentResponse(existing);
      if (existing) {
        throw coded(
          new ConflictException('An attachment with this id already exists'),
          ErrorCode.ATTACHMENT_ID_EXISTS,
        );
      }
    }

    const source = await this.prisma.noteAttachment.findUnique({
      where: { id: dto.attachmentId },
    });
    const canOpenSource =
      !!source &&
      (await this.noteAccessService.hasNoteAccess(userId, source.noteId))
        .hasAccess;
    if (!source || !canOpenSource) {
      throw attachmentNotFound();
    }

    let stored: StoredAttachment;
    try {
      stored = await copyAttachmentFile(
        this.storage,
        source.noteId,
        source.storedFilename,
        noteId,
        source.mimeType,
      );
    } catch (error) {
      if (isFileMissing(error)) throw attachmentNotFound();
      throw error;
    }

    try {
      const attachment = await this.prisma.$transaction(async (tx) => {
        const last = await tx.noteAttachment.aggregate({
          where: { noteId },
          _max: { position: true },
        });
        const created = await tx.noteAttachment.create({
          data: {
            ...copiedFields(source),
            storedFilename: stored.storedFilename,
            id: dto.id,
            noteId,
            uploadedByUserId: userId,
            position: (last._max.position ?? -1) + 1,
          },
        });

        await this.emitAttachmentChange(tx, noteId);

        return created;
      });

      return toAttachmentResponse(attachment);
    } catch (error) {
      await deleteStorageObject(this.storage, stored.key, this.logger);
      throw error;
    }
  }

  /**
   * Copies the files of a note's attachments into another note's folder and
   * returns the rows to write. Missing files are left out.
   */
  async copyFiles(
    attachments: NoteAttachment[],
    toNoteId: string,
  ): Promise<CopiedAttachment[]> {
    const copies: CopiedAttachment[] = [];
    try {
      for (const attachment of attachments) {
        try {
          const { storedFilename } = await copyAttachmentFile(
            this.storage,
            attachment.noteId,
            attachment.storedFilename,
            toNoteId,
            attachment.mimeType,
          );
          copies.push({
            ...copiedFields(attachment),
            storedFilename,
            position: copies.length,
          });
        } catch (error) {
          if (!isFileMissing(error)) throw error;
          this.logger.warn(
            `Left out attachment ${attachment.id} when copying note ${attachment.noteId}: its file is missing`,
          );
        }
      }
    } catch (error) {
      await this.deleteCopiedFiles(toNoteId, copies);
      throw error;
    }
    return copies;
  }

  async deleteCopiedFiles(
    noteId: string,
    copies: CopiedAttachment[],
  ): Promise<void> {
    for (const { storedFilename } of copies) {
      await deleteStorageObject(
        this.storage,
        this.attachmentKey(noteId, storedFilename),
        this.logger,
      );
    }
  }

  async findAll(userId: string, noteId: string) {
    const access = await this.noteAccessService.hasNoteAccess(userId, noteId);
    if (!access.hasAccess) {
      throw coded(
        new NotFoundException('Note not found'),
        ErrorCode.NOTE_NOT_FOUND,
      );
    }

    const attachments = await this.prisma.noteAttachment.findMany({
      where: { noteId },
      orderBy: { position: 'asc' },
    });

    return attachments.map(toAttachmentResponse);
  }

  async serveFile(userId: string, noteId: string, attachmentId: string) {
    const access = await this.noteAccessService.hasNoteAccess(userId, noteId);
    if (!access.hasAccess) {
      throw coded(
        new NotFoundException('Note not found'),
        ErrorCode.NOTE_NOT_FOUND,
      );
    }

    const attachment = await this.prisma.noteAttachment.findFirst({
      where: { id: attachmentId, noteId },
    });

    if (!attachment) {
      throw coded(
        new NotFoundException('Attachment not found'),
        ErrorCode.ATTACHMENT_NOT_FOUND,
      );
    }

    const object = await this.storage.get(
      this.attachmentKey(noteId, attachment.storedFilename),
    );
    if (!object) {
      throw coded(
        new NotFoundException('Attachment file not found'),
        ErrorCode.ATTACHMENT_NOT_FOUND,
      );
    }

    return { stream: object.body, attachment };
  }

  async remove(userId: string, noteId: string, attachmentId: string) {
    await this.noteAccessService.ensureNoteIsActive(noteId);

    const attachment = await this.prisma.noteAttachment.findFirst({
      where: { id: attachmentId, noteId },
    });

    if (!attachment) {
      throw coded(
        new NotFoundException('Attachment not found'),
        ErrorCode.ATTACHMENT_NOT_FOUND,
      );
    }

    // Owner can delete any attachment; editors can delete their own uploads
    const access = await this.noteAccessService.hasNoteAccess(
      userId,
      noteId,
      NoteSharePermission.editor,
    );
    if (!access.hasAccess) {
      throw coded(
        new NotFoundException('Note not found'),
        ErrorCode.NOTE_NOT_FOUND,
      );
    }
    if (!access.isOwner && attachment.uploadedByUserId !== userId) {
      throw coded(
        new BadRequestException('You can only delete attachments you uploaded'),
        ErrorCode.ATTACHMENT_NOT_YOURS,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.noteAttachment.delete({ where: { id: attachmentId } });

      await this.emitAttachmentChange(tx, noteId);
    });

    await deleteStorageObject(
      this.storage,
      this.attachmentKey(noteId, attachment.storedFilename),
      this.logger,
    );

    return { success: true };
  }

  async reorder(userId: string, noteId: string, orderedIds: string[]) {
    await this.noteAccessService.ensureNoteAccess(
      userId,
      noteId,
      NoteSharePermission.editor,
    );
    await this.noteAccessService.ensureNoteIsActive(noteId);

    const attachments = await this.prisma.noteAttachment.findMany({
      where: { noteId },
    });

    const attachmentIds = new Set(attachments.map((a) => a.id));
    if (orderedIds.length !== attachments.length) {
      throw coded(
        new BadRequestException(
          'Reorder must include exactly all attachment IDs for the note',
        ),
        ErrorCode.ATTACHMENT_ORDER_INVALID,
      );
    }
    for (const id of orderedIds) {
      if (!attachmentIds.has(id)) {
        throw coded(
          new BadRequestException(`Attachment ${id} not found in note`),
          ErrorCode.ATTACHMENT_NOT_FOUND,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      for (const [index, id] of orderedIds.entries()) {
        await tx.noteAttachment.update({
          where: { id },
          data: { position: index },
        });
      }

      await this.emitAttachmentChange(tx, noteId);
    });

    return this.findAll(userId, noteId);
  }

  deleteAllForNote(noteId: string): Promise<void> {
    return removeNoteAttachmentDir(this.storage, noteId, this.logger);
  }
}

export type CopiedAttachment = Pick<
  NoteAttachment,
  | 'type'
  | 'originalFilename'
  | 'storedFilename'
  | 'mimeType'
  | 'fileSize'
  | 'position'
>;

const copiedFields = ({
  type,
  originalFilename,
  mimeType,
  fileSize,
}: NoteAttachment) => ({ type, originalFilename, mimeType, fileSize });

const attachmentNotFound = () =>
  coded(
    new NotFoundException('Attachment not found'),
    ErrorCode.ATTACHMENT_NOT_FOUND,
  );
