import { MILLISECONDS_PER_DAY } from "../../common/constants/time.constants.ts";
import { pageOffset } from "../../common/pagination.ts";
import { escapeLike } from "../../common/utils/escape-like.ts";
import { vietnamMidnight } from "../../common/utils/time-interval.ts";
import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import type { PublicProgramQuery } from "./public-programs.schema.ts";

const withPublication = {
  specialEvent: true,
  publishedScheduleVersion: { select: { programId: true, status: true, snapshot: true } },
} satisfies Prisma.ProgramInclude;

export async function findPublicProgramPage(tx: Transaction, query: PublicProgramQuery, now: Date) {
  const predicates = [Prisma.sql`p.status IN ('PUBLISHED', 'CANCELLED')`, Prisma.sql`p.ends_at > ${now}`];
  if (query.fromDate) {
    predicates.push(Prisma.sql`p.starts_at >= ${vietnamMidnight(query.fromDate)}`);
  }
  if (query.toDate) {
    const nextMidnight = new Date(vietnamMidnight(query.toDate).getTime() + MILLISECONDS_PER_DAY);
    predicates.push(Prisma.sql`p.starts_at < ${nextMidnight}`);
  }
  if (query.search) {
    const pattern = `%${escapeLike(query.search)}%`;
    predicates.push(Prisma.sql`(p.name LIKE ${pattern} OR (
      p.status = 'PUBLISHED' AND p.schedule_disrupted_at IS NULL AND EXISTS (
        SELECT 1 FROM schedule_slots s
        JOIN artist_assignments aa ON aa.schedule_slot_id = s.id AND aa.status = 'PARTICIPATING'
        JOIN artists a ON a.id = aa.artist_id
        WHERE s.schedule_version_id = v.id AND a.stage_name LIKE ${pattern}
      )
    ))`);
  }
  const filtered = Prisma.sql`FROM programs p
    JOIN schedule_versions v ON v.id = p.published_schedule_version_id
      AND v.program_id = p.id AND v.status = 'PUBLISHED'
    WHERE ${Prisma.join(predicates, " AND ")}`;
  const [totals] = await tx.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total ${filtered}`;
  const page = await tx.$queryRaw<{ id: number }[]>`SELECT p.id ${filtered}
    ORDER BY p.starts_at ASC, p.id ASC LIMIT ${query.pageSize} OFFSET ${pageOffset(query)}`;
  if (!page.length) return { rows: [], total: Number(totals.total) };

  const rows = await tx.program.findMany({
    where: { id: { in: page.map(({ id }) => id) } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    include: withPublication,
  });
  return { rows, total: Number(totals.total) };
}

const publicArtistAssignments = {
  where: { status: "PARTICIPATING" },
  orderBy: { artistId: "asc" },
  select: { status: true, artist: { select: { stageName: true } } },
} satisfies Prisma.ScheduleSlot$artistAssignmentsArgs;

export async function findPublicProgramArtists(tx: Transaction, versionIds: number[]) {
  if (!versionIds.length) return new Map<number, Set<string>>();

  const slots = await tx.scheduleSlot.findMany({
    where: { scheduleVersionId: { in: versionIds }, artistAssignments: { some: publicArtistAssignments.where } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    select: { scheduleVersionId: true, artistAssignments: publicArtistAssignments },
  });
  const namesByVersion = new Map<number, Set<string>>();
  for (const { scheduleVersionId, artistAssignments } of slots) {
    const names = namesByVersion.get(scheduleVersionId) ?? new Set<string>();
    for (const { artist } of artistAssignments) names.add(artist.stageName);
    namesByVersion.set(scheduleVersionId, names);
  }
  return namesByVersion;
}

export function findPublicProgramVenue(tx: Transaction, areaId: number) {
  return tx.serviceArea.findUnique({ where: { id: areaId }, select: { name: true } });
}

export function findPublicProgramDetail(tx: Transaction, id: number) {
  return tx.program.findFirst({
    where: { id, status: { in: ["PUBLISHED", "CANCELLED"] }, publishedScheduleVersionId: { not: null } },
    include: {
      ...withPublication,
      publishedScheduleVersion: { select: {
        ...withPublication.publishedScheduleVersion.select,
        scheduleSlots: {
          orderBy: [{ startsAt: "asc" }, { id: "asc" }],
          select: {
            id: true, kind: true, stage: true, content: true, startsAt: true, endsAt: true,
            artistAssignments: publicArtistAssignments,
          },
        },
      } },
    },
  });
}
