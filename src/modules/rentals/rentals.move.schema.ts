import { z } from "zod";
import { MAX_SIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { roomRentalDto } from "./rentals.schema.ts";

export const MOVE_TARGET_REASONS = [
  "ROOM_UNAVAILABLE",
  "ROOM_OCCUPIED",
  "ROOM_NOT_READY",
  "CAPACITY_EXCEEDED",
  "SLOT_CONFLICT",
] as const;

export type MoveTargetReason = (typeof MOVE_TARGET_REASONS)[number];

export const moveRentalInput = z.strictObject({
  roomId: z.int().positive().max(MAX_SIGNED_INT),
  reason: z.string().trim().min(1).max(255).optional(),
});

export type MoveRentalInput = z.output<typeof moveRentalInput>;

export const moveOptionRoomDto = z.object({
  id: z.int().positive(),
  code: z.string(),
  name: z.string(),
  capacity: z.int().positive(),
  available: z.boolean(),
  reason: z.enum(MOVE_TARGET_REASONS).nullable(),
});

export const moveOptionsDto = z.object({
  rooms: z.array(moveOptionRoomDto),
  currentCharge: z.int().min(0),
});

export type MoveOptionsDto = z.infer<typeof moveOptionsDto>;

export const moveRentalResultDto = z.object({
  from: roomRentalDto,
  to: roomRentalDto,
});

export type MoveRentalResultDto = z.infer<typeof moveRentalResultDto>;
