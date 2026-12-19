// Owner "customer was texted" notices. Pure rules only - no Supabase, no Next -
// so node:test can load it (see owner-notice.test.ts). The wiring is in sms.ts.
//
// Owner's request: for the first 5 distinct customers texted after the start
// moment, text his cell each time a customer text goes out, so he knows the
// system really reached them. After 5 customers it stops for new ones.

/** Only customers first texted at or after this moment count toward the 5. */
export const OWNER_NOTICE_START = "2026-12-19T00:00:00-05:00"
export const OWNER_NOTICE_LIMIT = 5
export const OWNER_NOTICE_KIND = "owner_notice"

/** A logged outbound message, as much of it as the decision needs. */
export interface LoggedSms {
  phone10: string
  created_at: string
}

/**
 * The first `limit` distinct customer phones, ordered by each phone's earliest
 * message. `rows` must already be outbound + status 'sent' + not test; the
 * start cutoff and the owner's own number are enforced here too.
 */
export function firstCustomersTexted(
  rows: LoggedSms[],
  ownerPhone10: string,
  since: string = OWNER_NOTICE_START,
  limit: number = OWNER_NOTICE_LIMIT
): string[] {
  const sinceMs = Date.parse(since)
  const firstSeen = new Map<string, number>()
  for (const r of rows) {
    if (r.phone10 === ownerPhone10) continue
    const t = Date.parse(r.created_at)
    if (Number.isNaN(t) || t < sinceMs) continue
    const prev = firstSeen.get(r.phone10)
    if (prev === undefined || t < prev) firstSeen.set(r.phone10, t)
  }
  return [...firstSeen.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, limit)
    .map(([phone]) => phone)
}

/** True when this customer is one of the first 5 customers texted since the start. */
export function shouldNotifyOwner(
  rows: LoggedSms[],
  phone10: string,
  ownerPhone10: string,
  since: string = OWNER_NOTICE_START,
  limit: number = OWNER_NOTICE_LIMIT
): boolean {
  if (phone10 === ownerPhone10) return false
  return firstCustomersTexted(rows, ownerPhone10, since, limit).includes(phone10)
}

const KIND_WORDS: Record<string, string> = {
  quote_ready: "quote link",
  quote_accepted: "quote accepted confirmation",
  invoice: "invoice",
  receipt: "receipt",
  reminder: "appointment reminder",
  appointment_confirmed: "appointment confirmation",
  review: "review request",
  quote_followup: "quote follow-up",
  on_my_way: "on the way",
  arrived: "arrived",
  manual: "manual text from the CRM",
}

/** Plain words for an sms kind. Unknown kinds fall back to the kind with spaces. */
export function kindLabel(kind: string): string {
  const known = KIND_WORDS[kind]
  if (known) return known
  const words = kind.replace(/_+/g, " ").trim()
  return words ? `${words} text` : "text"
}

function dashedPhone(phone10: string): string {
  return `${phone10.slice(0, 3)}-${phone10.slice(3, 6)}-${phone10.slice(6)}`
}

/** "Customer texted: John Fletcher (704-309-0457) - appointment reminder." GSM-7. */
export function ownerNoticeText(args: { name: string | null; phone10: string; kind: string; linkFailed?: boolean }): string {
  const phone = dashedPhone(args.phone10)
  const who = args.name?.trim() ? `${args.name.trim()} (${phone})` : phone
  return `Customer texted: ${who} - ${kindLabel(args.kind)}.${args.linkFailed ? " The link itself did NOT send." : ""}`
}

/** How one accept-time customer text went. */
export type AcceptTextOutcome =
  | { status: "sent" }
  | { status: "test" } // test mode: it went to the owner's cell, not the customer
  | { status: "not_sent"; reason: string }

/** Pass linkResult only where the link is the point (the invoice): prose without it is a failure. */
export function acceptOutcomeFromResult(
  r: { sent: boolean; test: boolean; reason?: string; linkResult?: { sent: boolean } } | null
): AcceptTextOutcome {
  if (!r) return { status: "not_sent", reason: "send failed" }
  if (!r.sent) return { status: "not_sent", reason: r.reason ?? "send failed" }
  if (r.linkResult && !r.linkResult.sent) return { status: "not_sent", reason: "link did not send" }
  return r.test ? { status: "test" } : { status: "sent" }
}

/**
 * The sentence appended to the owner's "accepted" text saying which customer
 * texts really went out. e.g. "John was texted the appointment time and invoice." or
 * "John was NOT texted: no consent."
 */
export function acceptTextsSummary(args: {
  firstName: string
  hasAppointment: boolean
  appointmentText: AcceptTextOutcome
  /** null = never attempted (no invoice was created); left out of the sentence. */
  invoiceText: AcceptTextOutcome | null
}): string {
  const first = args.firstName.trim() || "Customer"
  const parts: { label: string; o: AcceptTextOutcome }[] = [
    { label: args.hasAppointment ? "appointment time" : "confirmation", o: args.appointmentText },
  ]
  if (args.invoiceText) parts.push({ label: "invoice", o: args.invoiceText })
  const sent = parts.filter((p) => p.o.status === "sent")
  const test = parts.filter((p) => p.o.status === "test")
  const failed = parts.filter((p): p is { label: string; o: { status: "not_sent"; reason: string } } => p.o.status === "not_sent")

  if (sent.length === 0 && test.length === 0) {
    return `${first} was NOT texted: ${failed[0]?.o.reason ?? "send failed"}.`
  }
  if (sent.length === 0 && failed.length === 0) {
    return `${first} was NOT texted (test mode, sent to your cell instead).`
  }
  const sentWords = `the ${sent.map((p) => p.label).join(" and ")}`
  const missing = [...test.map((p) => `the ${p.label} (test mode)`), ...failed.map((p) => `the ${p.label} (${p.o.reason})`)]
  return missing.length === 0
    ? `${first} was texted ${sentWords}.`
    : `${first} was texted ${sentWords} but NOT ${missing.join(" or ")}.`
}
