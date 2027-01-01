'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import FullCalendar from '@fullcalendar/react';
import dayGridPlugin from '@fullcalendar/react/daygrid';
import interactionPlugin from '@fullcalendar/react/interaction';
import listPlugin from '@fullcalendar/react/list';
import zhCnLocale from '@fullcalendar/react/locales/zh-cn';
import classicThemePlugin from '@fullcalendar/react/themes/classic';
import '@fullcalendar/react/skeleton.css';
import '@fullcalendar/react/themes/classic/theme.css';
import './calendar.css';
import { useFinePointer } from '@/components/page-tree-dnd';
import type { DatabaseRowInfo } from '@/lib/docs/database';
import type { DatabaseProperty } from '@/lib/docs/database-schema';

const PLUGINS = [classicThemePlugin, dayGridPlugin, listPlugin, interactionPlugin];

function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const query = window.matchMedia('(max-width: 639px)');
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

/** The day a row sits on. Values the definition no longer accepts are already left out of `properties`. */
export function calendarDateOf(row: DatabaseRowInfo, property: DatabaseProperty): string | null {
  const value = row.properties[property.key];
  return typeof value === 'string' ? value : null;
}

/**
 * What a dropped event does: saves its new day on the row, and puts the event back when the row
 * is unknown or the save did not go through.
 */
export async function dropEventOnDay(
  info: { event: { id: string; startStr: string }; revert: () => void },
  rows: Map<string, DatabaseRowInfo>,
  onChangeDate: (row: DatabaseRowInfo, date: string | null) => Promise<boolean>,
): Promise<void> {
  const row = rows.get(info.event.id);
  if (!row || !row.canEdit) {
    info.revert();
    return;
  }
  if (!(await onChangeDate(row, info.event.startStr.slice(0, 10)))) info.revert();
}

/**
 * Rows on a month grid by a date property. Dragging an event to another day changes the date.
 * On phones and narrow screens the calendar becomes a month list, and a list of date fields
 * below it changes dates instead. Rows without a date are listed below on every screen.
 */
export function CalendarView({
  rows,
  property,
  onChangeDate,
}: {
  rows: DatabaseRowInfo[];
  property: DatabaseProperty;
  /** Resolves to `false` when the change was not saved, so the calendar puts the event back. */
  onChangeDate: (row: DatabaseRowInfo, date: string | null) => Promise<boolean>;
}) {
  const router = useRouter();
  const fine = useFinePointer();
  const narrow = useNarrow();
  const compact = !fine || narrow;
  const [range, setRange] = useState<{ start: string; end: string } | null>(null);
  const byId = useMemo(() => new Map(rows.map((row) => [row.docId, row])), [rows]);
  const events = useMemo(
    () =>
      rows.flatMap((row) => {
        const date = calendarDateOf(row, property);
        return date ? [{ id: row.docId, title: row.title, start: date, allDay: true, url: row.url, editable: row.canEdit && !compact }] : [];
      }),
    [rows, property, compact],
  );

  const unscheduled = rows.filter((row) => calendarDateOf(row, property) === null);
  const shownInRange =
    compact && range
      ? rows.filter((row) => {
          const date = calendarDateOf(row, property);
          return row.canEdit && date !== null && date >= range.start && date < range.end;
        })
      : [];
  const listed = [...shownInRange, ...unscheduled];

  return (
    <div data-calendar>
      <FullCalendar
        key={compact ? 'list' : 'grid'}
        plugins={PLUGINS}
        locale={zhCnLocale}
        scopeClass="nx-calendar"
        initialView={compact ? 'listMonth' : 'dayGridMonth'}
        headerToolbar={{ start: 'title', end: 'today prev,next' }}
        height="auto"
        events={events}
        eventDurationEditable={false}
        dayMaxEventRows={4}
        datesSet={(info) => setRange({ start: info.startStr.slice(0, 10), end: info.endStr.slice(0, 10) })}
        eventClick={(info) => {
          info.jsEvent.preventDefault();
          const row = byId.get(info.event.id);
          if (row) router.push(row.url);
        }}
        eventDrop={(info) => void dropEventOnDay(info, byId, onChangeDate)}
      />
      {listed.length > 0 && (
        <section
          aria-label={compact ? '改日期' : `未排期（${unscheduled.length}）`}
          className="mt-3 rounded-xl border border-[var(--lg-border)] bg-[var(--lg-glass)] px-3 py-2"
        >
          <h3 className="py-1 text-[12px] font-semibold text-[var(--lg-text-2)]">
            {compact ? `改${property.name}` : `未排期（${unscheduled.length}）`}
          </h3>
          <ul className="flex flex-col">
            {listed.map((row) => {
              const date = calendarDateOf(row, property);
              return (
                <li
                  key={row.docId}
                  data-calendar-row={row.docId}
                  className="flex min-h-10 items-center justify-between gap-2 border-t border-[var(--lg-hairline)] py-1.5 first:border-t-0"
                >
                  <Link href={row.url} className="min-w-0 truncate text-[13px] text-[var(--lg-text)] hover:underline">
                    {row.title}
                  </Link>
                  {row.canEdit ? (
                    <input
                      type="date"
                      aria-label={property.name}
                      className="lg-input !h-8 !w-[150px] shrink-0 !px-2 !text-[12.5px]"
                      value={date ?? ''}
                      onChange={(event) => void onChangeDate(row, event.target.value || null)}
                    />
                  ) : (
                    <span className="shrink-0 text-[12px] tabular-nums text-[var(--lg-text-3)]">{date ?? '未排期'}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
