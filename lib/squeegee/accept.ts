// Pure rules for what happens when a customer accepts a quote. No Supabase, no
// Next, so node:test can load it (see accept.test.ts).
//
// Owner's rule: if the job already has an appointment date when the customer
// accepts, accepting means it IS scheduled. No date -> 'approved' as before.

import { formatApptLabel } from "./sms-templates.ts"

/** Statuses a job never moves backwards from on accept. */
const FINAL_STATUSES = new Set(["scheduled", "complete"])

/**
 * The status an accepted quote should put its job in, or null to leave the job
 * alone (already scheduled or complete - never downgrade).
 */
export function statusOnAccept(
  currentStatus: string | null | undefined,
  appointmentDate: string | null | undefined
): "scheduled" | "approved" | null {
  if (currentStatus && FINAL_STATUSES.has(currentStatus)) return null
  return appointmentDate ? "scheduled" : "approved"
}

/**
 * The job's appointment, or null when there isn't one or its day (ET) has
 * already passed - an old date must not tell a customer they're on the schedule.
 */
export function liveAppointment(
  job: { appointment_date?: string | null; appointment_time?: string | null } | null,
  today: string
): { date: string; time: string | null } | null {
  if (!job?.appointment_date || job.appointment_date < today) return null
  return { date: job.appointment_date, time: job.appointment_time ?? null }
}

/** True when accept should create the Cal.com booking itself. */
export function needsCalBooking(job: {
  appointment_date?: string | null
  appointment_time?: string | null
  cal_booking_uid?: string | null
  google_calendar_event_id?: string | null
}): boolean {
  return Boolean(
    job.appointment_date && job.appointment_time && !job.cal_booking_uid && !job.google_calendar_event_id
  )
}

/** Activity note, same style as the schedule route. */
export function scheduledActivityNote(
  date: string,
  time: string | null,
  calendar: CalendarOutcome
): string {
  const when = time ? `${date} at ${time.slice(0, 5)}` : date
  return `Scheduled for ${when} (quote accepted)${calendar === "failed" ? " (Cal.com sync failed - CRM-only)" : ""}`
}

/** How the calendar side went: booked now, already on a calendar, failed, or nothing to book. */
export type CalendarOutcome = "booked" | "existing" | "failed" | "not_applicable"

/** Owner's cell text. Plain hyphen, GSM-7 only. */
export function ownerAcceptedText(args: {
  clientName: string
  total: number
  serviceNames: string[]
  appointment: { date: string; time: string | null } | null
  /** The job's appointment date when that day has already passed. */
  pastDate?: string | null
  /** The linked job could not be read, so its date is unknown. */
  jobUnreadable?: boolean
  /** Only an explicit false is reported as a problem. */
  jobSaved?: boolean
  calendar?: CalendarOutcome
  invoiceCreated?: boolean
  /** Which customer texts went out, e.g. from acceptTextsSummary. Appended as-is. */
  textsSummary?: string
}): string {
  const services = args.serviceNames.join(", ")
  const head = `Dr. Squeegee: ${args.clientName} accepted. $${Number(args.total).toFixed(2)}${services ? `, ${services}` : ""}`
  const sentences: string[] = []
  if (args.appointment) {
    sentences.push(`${head}, ${formatApptLabel(args.appointment.date, args.appointment.time)}.`)
  } else if (args.jobUnreadable) {
    sentences.push(`${head}.`, "Couldn't read the job in the CRM - check its date and status.")
  } else if (args.pastDate) {
    sentences.push(`${head}.`, `The job's date (${formatApptLabel(args.pastDate, null)}) has passed - set a new one.`)
  } else {
    sentences.push(`${head}.`, "No time set yet.")
  }
  if (args.textsSummary) sentences.push(args.textsSummary)
  if (args.jobSaved === false && !args.jobUnreadable) sentences.push("Job status did NOT save in the CRM - check it.")
  if (args.calendar === "failed") sentences.push("Calendar booking FAILED - add it yourself.")
  if (args.invoiceCreated === false) sentences.push("Invoice was NOT created or texted - make it in the CRM.")
  return sentences.join(" ")
}
