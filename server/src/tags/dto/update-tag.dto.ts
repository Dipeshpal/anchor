import { IsInt, IsOptional, IsString, Min } from 'class-validator';

/**
 * Declared field by field rather than through PartialType so the validation
 * metadata stays local: inherited metadata does not survive the bundled
 * serverless build, and `whitelist: true` then strips every field, turning a
 * rename into a no-op that still answers 200.
 */
export class UpdateTagDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsString()
  @IsOptional()
  color?: string;

  // Stale → 409 with the full serverTag; absent → unconditional write.
  @IsInt()
  @Min(1)
  @IsOptional()
  baseVersion?: number;
}
