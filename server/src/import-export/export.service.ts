import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Response } from 'express';
import { ZipArchive, type ZipEntryData } from 'archiver';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { NoteState } from 'src/generated/prisma/enums';
import { StorageConfig } from '../config/configuration';
import { noteAttachmentKey } from '../notes/utils/attachment-storage.util';
import { STORAGE, type StorageDriver } from '../storage/storage.types';
import {
  buildManifest,
  ExportManifestV1,
  ExportNoteRow,
} from './export-manifest.util';
import { ExportFormat } from './dto/export-query.dto';
import { planMarkdownExport } from './markdown/markdown-export.util';
import { coded } from '../common/errors/coded';
import { ErrorCode } from '../common/errors/error-code';

const NOTES_PAGE_SIZE = 500;

const NOTE_EXPORT_INCLUDE = {
  tags: {
    where: { isDeleted: false },
    select: { id: true, userId: true },
  },
  attachments: {
    orderBy: { position: 'asc' as const },
    select: {
      id: true,
      type: true,
      originalFilename: true,
      storedFilename: true,
      mimeType: true,
      fileSize: true,
      position: true,
    },
  },
  sharedWith: {
    where: { isDeleted: false },
    select: {
      sharedWithUserId: true,
      sharedByUser: { select: { name: true, email: true } },
    },
  },
} as const;

@Injectable()
export class ExportService {
  private readonly logger = new Logger(ExportService.name);

  constructor(
    private prisma: PrismaService,
    @Inject(StorageConfig.KEY)
    private storageConfig: ConfigType<typeof StorageConfig>,
    @Inject(STORAGE)
    private readonly storage: StorageDriver,
  ) {}

  async streamExport(
    userId: string,
    res: Response,
    format: ExportFormat = 'anchor',
  ): Promise<void> {
    const { manifest, diskPathByAttachmentId } =
      await this.buildExportManifest(userId);

    const date = new Date().toISOString().slice(0, 10);
    const filename =
      format === 'markdown'
        ? `anchor-markdown-${date}.zip`
        : `anchor-export-${date}.zip`;
    const archive = this.openArchive(res, filename);

    if (format === 'markdown') {
      this.appendMarkdownEntries(archive, manifest, diskPathByAttachmentId);
    } else {
      this.appendAnchorEntries(archive, manifest, diskPathByAttachmentId);
    }

    await archive.finalize();
  }

  private openArchive(res: Response, filename: string): ZipArchive {
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const archive = new ZipArchive({ zlib: { level: 6 } });
    archive.on('error', (error) => {
      this.logger.error(`Export archive failed: ${error.message}`);
      res.destroy(error);
    });
    archive.on('warning', (warning) => {
      this.logger.warn(`Export archive warning: ${warning.message}`);
    });
    archive.pipe(res);
    return archive;
  }

  private appendAnchorEntries(
    archive: ZipArchive,
    manifest: ExportManifestV1,
    diskPathByAttachmentId: Map<string, Buffer>,
  ): void {
    archive.append(JSON.stringify(manifest, null, 2), {
      name: 'manifest.json',
    });

    for (const note of manifest.notes) {
      for (const attachment of note.attachments) {
        const data = diskPathByAttachmentId.get(attachment.id);
        if (data) {
          // Media is already compressed; store without deflate
          const entry: ZipEntryData = {
            name: attachment.archivePath,
            store: true,
          };
          archive.append(data, entry);
        }
      }
    }
  }

  private appendMarkdownEntries(
    archive: ZipArchive,
    manifest: ExportManifestV1,
    diskPathByAttachmentId: Map<string, Buffer>,
  ): void {
    const { entries, warnings } = planMarkdownExport(manifest);

    for (const warning of warnings) {
      this.logger.warn(`Markdown export: ${warning}`);
    }

    for (const entry of entries) {
      archive.append(entry.markdown, {
        name: entry.path,
        date: new Date(entry.updatedAt),
      });
      for (const attachment of entry.attachments) {
        const data = diskPathByAttachmentId.get(attachment.attachmentId);
        if (data) {
          const file: ZipEntryData = {
            name: attachment.archivePath,
            store: true,
          };
          archive.append(data, file);
        }
      }
    }
  }

  private async buildExportManifest(userId: string): Promise<{
    manifest: ExportManifestV1;
    diskPathByAttachmentId: Map<string, Buffer>;
  }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true },
    });
    if (!user) {
      throw coded(
        new NotFoundException('User not found'),
        ErrorCode.USER_NOT_FOUND,
      );
    }

    const tags = await this.prisma.tag.findMany({
      where: { userId, isDeleted: false },
      select: { id: true, name: true, color: true },
      orderBy: { name: 'asc' },
    });

    const ownedNotes = await this.fetchNotesPaged(userId, {
      userId,
      state: { in: [NoteState.active, NoteState.trashed] },
    });

    const sharedNotes = await this.fetchNotesPaged(userId, {
      userId: { not: userId },
      state: NoteState.active,
      sharedWith: {
        some: { sharedWithUserId: userId, isDeleted: false },
      },
    });

    const manifest = buildManifest({
      user,
      serverVersion: this.readServerVersion(),
      tags,
      ownedNotes,
      sharedNotes,
      warnings: [],
    });

    const diskPathByAttachmentId = await this.verifyAttachmentFiles(
      manifest,
      ownedNotes.concat(sharedNotes),
    );

    return { manifest, diskPathByAttachmentId };
  }

  private async fetchNotesPaged(
    userId: string,
    where: Record<string, unknown>,
  ): Promise<ExportNoteRow[]> {
    const notes: ExportNoteRow[] = [];
    let cursor: string | undefined;

    for (;;) {
      const page = await this.prisma.note.findMany({
        where,
        include: {
          ...NOTE_EXPORT_INCLUDE,
          pins: { where: { userId }, select: { userId: true } },
          archives: { where: { userId }, select: { userId: true } },
          reminders: {
            where: { userId },
            select: { userId: true, remindAt: true, recurrence: true },
          },
        },
        orderBy: { id: 'asc' },
        take: NOTES_PAGE_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      notes.push(...(page as unknown as ExportNoteRow[]));
      if (page.length < NOTES_PAGE_SIZE) {
        return notes;
      }
      cursor = page[page.length - 1].id;
    }
  }

  /**
   * Drops manifest entries for attachment files missing on disk (recording
   * a warning for each) so archiver doesn't abort mid-stream, and returns
   * the attachmentId -> absolute disk path map for the surviving entries.
   */
  private async verifyAttachmentFiles(
    manifest: ExportManifestV1,
    rows: ExportNoteRow[],
  ): Promise<Map<string, Buffer>> {
    const storedFilenames = new Map(
      rows.flatMap((row) =>
        row.attachments.map(
          (a) => [a.id, a.storedFilename] as [string, string],
        ),
      ),
    );
    const buffers = new Map<string, Buffer>();

    for (const note of manifest.notes) {
      const present: typeof note.attachments = [];
      for (const attachment of note.attachments) {
        const storedFilename = storedFilenames.get(attachment.id);
        const key = storedFilename
          ? this.attachmentKey(note.id, storedFilename)
          : null;
        const data = key ? await this.readObject(key) : null;
        if (data) {
          buffers.set(attachment.id, data);
          present.push(attachment);
        } else {
          manifest.warnings.push(
            `Attachment file missing on disk: ${attachment.originalFilename} (note ${note.id})`,
          );
        }
      }
      note.attachments = present;
    }

    manifest.counts.attachments = manifest.notes.reduce(
      (sum, n) => sum + n.attachments.length,
      0,
    );

    return buffers;
  }

  private attachmentKey(noteId: string, storedFilename: string): string | null {
    try {
      return noteAttachmentKey(noteId, storedFilename);
    } catch {
      return null;
    }
  }

  private async readObject(key: string): Promise<Buffer | null> {
    const object = await this.storage.get(key);
    if (!object) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of object.body) {
      chunks.push(Buffer.from(chunk as Buffer));
    }
    return Buffer.concat(chunks);
  }

  private readServerVersion(): string | null {
    try {
      const packageJson = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
      ) as { version?: string };
      return packageJson.version ?? null;
    } catch {
      return process.env.npm_package_version ?? null;
    }
  }
}
