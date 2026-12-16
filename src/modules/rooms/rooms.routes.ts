import { Router } from 'express';
import { rateLimit } from '../../common/middleware/rate-limit.ts';
import { requireToken } from '../auth/auth-cookie.ts';
import {
  createStudyRoom,
  enterMaintenanceBody,
  listRoomsQuery,
  maintenanceImpactQuery,
  patchStudyRoom,
  roomAvailabilityQuery,
  roomId,
} from './rooms.schema.ts';
import {
  createRoom,
  deleteRoom,
  enterMaintenance,
  exitMaintenance,
  listPublicRoomAvailability,
  listRooms,
  listStaffRoomAvailability,
  previewMaintenanceImpact,
  roomDetail,
  updateRoom,
} from './rooms.service.ts';

/** Per-minute availability budgets. The anonymous calendar is stricter than the staff calendar. */
export interface RoomAvailabilityRateLimits {
  publicPerMinute: number;
  staffPerMinute: number;
}

/** Availability route settings: per-minute budgets plus the published booking horizon. */
export interface RoomAvailabilitySettings extends RoomAvailabilityRateLimits {
  bookingHorizonDays: number;
}

export function createRoomRoutes({
  publicPerMinute,
  staffPerMinute,
  bookingHorizonDays,
}: RoomAvailabilitySettings) {
  const roomRoutes = Router();
  const publicRoomRoutes = Router();

  publicRoomRoutes.get(
    '/availability',
    rateLimit(publicPerMinute),
    async (req, res) => {
      res.json(
        await listPublicRoomAvailability(
          roomAvailabilityQuery().parse(req.query),
          bookingHorizonDays,
        ),
      );
    },
  );

  roomRoutes.get('/', async (req, res) => {
    res.json(await listRooms(requireToken(req), listRoomsQuery.parse(req.query)));
  });

  // Registered before `/:id` so "availability" is never parsed as a room ID.
  roomRoutes.get(
    '/availability',
    rateLimit(staffPerMinute),
    async (req, res) => {
      res.json(
        await listStaffRoomAvailability(
          requireToken(req),
          roomAvailabilityQuery({ allowPast: true }).parse(req.query),
          bookingHorizonDays,
        ),
      );
    },
  );

  roomRoutes.post('/', async (req, res) => {
    res
      .status(201)
      .json(await createRoom(requireToken(req), createStudyRoom.parse(req.body)));
  });

  roomRoutes.get('/:id', async (req, res) => {
    res.json(await roomDetail(requireToken(req), roomId.parse(req.params.id)));
  });

  roomRoutes.patch('/:id', async (req, res) => {
    res.json(
      await updateRoom(
        requireToken(req),
        roomId.parse(req.params.id),
        patchStudyRoom.parse(req.body),
      ),
    );
  });

  roomRoutes.delete('/:id', async (req, res) => {
    await deleteRoom(requireToken(req), roomId.parse(req.params.id));
    res.status(204).end();
  });

  roomRoutes.get('/:id/maintenance-impact', async (req, res) => {
    const token = requireToken(req);
    const id = roomId.parse(req.params.id);
    maintenanceImpactQuery.parse(req.query);
    res.json(await previewMaintenanceImpact(token, id));
  });

  roomRoutes.post('/:id/enter-maintenance', async (req, res) => {
    res.json(
      await enterMaintenance(
        requireToken(req),
        roomId.parse(req.params.id),
        enterMaintenanceBody.parse(req.body),
      ),
    );
  });

  roomRoutes.post('/:id/exit-maintenance', async (req, res) => {
    await exitMaintenance(requireToken(req), roomId.parse(req.params.id));
    res.status(204).end();
  });

  return { roomRoutes, publicRoomRoutes };
}
