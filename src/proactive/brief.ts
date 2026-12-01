export interface CalendarEvent {
  title: string;
  start: string;
  end?: string;
  allDay?: boolean;
}

export interface BriefInput {
  events?: CalendarEvent[] | null;
  unreadMail?: number | null;
  tasks?: string[] | null;
  tzOffsetMinutes?: number;
  now?: Date;
}

export interface Brief {
  text: string;
  partial: boolean;
  missing: string[];
}

function localDay(d: Date, off: number): string {
  return new Date(d.getTime() + off * 60_000).toISOString().slice(0, 10);
}

export function buildMorningBrief(input: BriefInput): Brief {
  const now = input.now ?? new Date();
  const off = input.tzOffsetMinutes ?? 0;
  const today = localDay(now, off);
  const missing: string[] = [];
  const lines: string[] = [];

  if (input.events == null) {
    missing.push("calendar");
  } else {
    const todays = input.events.filter((e) => localDay(new Date(e.start), off) === today);
    const allDay = todays.filter((e) => e.allDay);
    const timed = todays.filter((e) => !e.allDay).sort((a, b) => a.start.localeCompare(b.start));
    if (todays.length === 0) lines.push("No events today.");
    else {
      if (allDay.length) lines.push(`All day: ${allDay.map((e) => e.title).join(", ")}.`);
      for (const e of timed) {
        const t = new Date(new Date(e.start).getTime() + off * 60_000).toISOString().slice(11, 16);
        lines.push(`${t} ${e.title}`);
      }
    }
  }

  if (input.unreadMail == null) missing.push("mail");
  else lines.push(`${input.unreadMail} unread email${input.unreadMail === 1 ? "" : "s"}.`);

  if (input.tasks == null) missing.push("tasks");
  else if (input.tasks.length) lines.push(`Tasks: ${input.tasks.slice(0, 5).join("; ")}.`);

  if (missing.length) lines.push(`(Partial brief: ${missing.join(", ")} unavailable.)`);
  return { text: lines.join("\n"), partial: missing.length > 0, missing };
}
