import { IsInt, IsNotEmpty, IsString, Min } from 'class-validator';

/** What the browser sends before uploading a file straight to the bucket. */
export class PresignAttachmentDto {
  @IsString()
  @IsNotEmpty()
  filename!: string;

  @IsString()
  @IsNotEmpty()
  mimeType!: string;

  @IsInt()
  @Min(1)
  size!: number;
}
