import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import type { CurrentShiftDto, HandoverPreviewDto } from "./shifts.schema.ts";

/** Preview arrays use unique IDs for ordering and their DTOs have fixed field order. */
export function shiftRevision(operation: "OPEN" | "CLOSE", fields: object): string {
  return createHash("sha256").update(JSON.stringify([operation, fields])).digest("hex");
}

type PreviewChange =
  | { operation: "OPEN"; preview: HandoverPreviewDto }
  | { operation: "CLOSE"; preview: CurrentShiftDto };

export class ShiftPreviewChanged extends ApiError {
  readonly details: PreviewChange;

  constructor(details: PreviewChange) {
    super(409, "SHIFT_PREVIEW_CHANGED", "Shift data changed. Review the updated preview before confirming.");
    this.details = details;
  }
}
