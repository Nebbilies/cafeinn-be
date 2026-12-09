export type DemoMode = "current" | "legacy" | "upgrade";

export function demoCalendar(referenceDate: string) {
  const base = Date.parse(`${referenceDate}T00:00:00+07:00`);
  const at = (day: number, hour = 8, minute = 0) =>
    new Date(base + ((day * 24 + hour) * 60 + minute) * 60000);
  const date = (day: number) =>
    new Date(
      new Date(base + day * 86400000 + 7 * 3600000).toISOString().slice(0, 10),
    );
  const meta = (time = at(-60)) => ({ createdAt: time, updatedAt: time });
  return { at, date, meta };
}

export type DemoCalendar = ReturnType<typeof demoCalendar>;
