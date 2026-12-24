import {
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { NoteReminderDto } from './note-reminder.dto';

/**
 * Every field is optional: a PATCH carries only what changed.
 *
 * Declared field by field rather than through PartialType(OmitType(...)) so the
 * validation metadata is local to this class. The inherited-metadata route
 * silently loses the decorators in the bundled serverless build, and with
 * `whitelist: true` that turns every update into a no-op that still answers 200.
 */
export class UpdateNoteDto {
  // Blank is allowed and canonical for "no title".
  @IsString()
  @IsOptional()
  title?: string;

  @IsString()
  @IsOptional()
  content?: string;

  @IsBoolean()
  @IsOptional()
  isPinned?: boolean;

  @IsBoolean()
  @IsOptional()
  isArchived?: boolean;

  // null clears it.
  @IsString()
  @IsOptional()
  background?: string | null;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  tagIds?: string[];

  // null clears the reminder; absent leaves it alone.
  @ValidateNested()
  @Type(() => NoteReminderDto)
  @IsOptional()
  reminder?: NoteReminderDto | null;

  // Version the client based its edit on. Stale → 409 with the full
  // serverNote; absent → unconditional write.
  @IsInt()
  @Min(1)
  @IsOptional()
  baseVersion?: number;

  // History keeps the text this save replaces, even if the same person wrote it.
  @IsBoolean()
  @IsOptional()
  replacesOtherEdit?: boolean;
}
