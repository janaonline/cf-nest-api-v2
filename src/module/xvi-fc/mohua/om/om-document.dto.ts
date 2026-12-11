import { IsInt, IsObject, Min } from 'class-validator';

/** One save of the OM the SO is editing: the whole TipTap document and the revision it was edited from. */
export class SaveOmDocumentDto {
  /** Checked and cleaned by `sanitizeOmDocument`, not by class-validator (it is a free-form tree). */
  @IsObject()
  document!: Record<string, unknown>;

  @IsInt()
  @Min(0)
  revision!: number;
}

/** Reset to the system OM: only the revision the page is on. */
export class ResetOmDocumentDto {
  @IsInt()
  @Min(0)
  revision!: number;
}
