import { IsInt, IsNotEmpty, IsString, Min } from 'class-validator';

/** What the browser sends after the file is in the bucket. */
export class ConfirmAttachmentDto {
  @IsString()
  @IsNotEmpty()
  key!: string;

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
