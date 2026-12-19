import { test } from "node:test"
import assert from "node:assert/strict"
import { liveAppointment, statusOnAccept, needsCalBooking, scheduledActivityNote, ownerAcceptedText } from "./accept.ts"
import { smsTemplates } from "./sms-templates.ts"
import { isGsm7 } from "./gsm7.ts"

test("statusOnAccept: a date makes it scheduled, no date keeps approved", () => {
  assert.equal(statusOnAccept("quoted", "2026-12-22"), "scheduled")
  assert.equal(statusOnAccept("new", "2026-12-22"), "scheduled")
  assert.equal(statusOnAccept("quoted", null), "approved")
  assert.equal(statusOnAccept("approved", undefined), "approved")
})

test("statusOnAccept never downgrades scheduled or complete jobs", () => {
  assert.equal(statusOnAccept("scheduled", "2026-12-22"), null)
  assert.equal(statusOnAccept("scheduled", null), null)
  assert.equal(statusOnAccept("complete", "2026-12-22"), null)
})

test("needsCalBooking needs date and time and no existing calendar entry", () => {
  const base = { appointment_date: "2026-12-22", appointment_time: "10:30:00" }
  assert.equal(needsCalBooking(base), true)
  assert.equal(needsCalBooking({ ...base, appointment_time: null }), false)
  assert.equal(needsCalBooking({ ...base, appointment_date: null }), false)
  assert.equal(needsCalBooking({ ...base, cal_booking_uid: "abc" }), false)
  assert.equal(needsCalBooking({ ...base, google_calendar_event_id: "evt" }), false)
})

test("scheduledActivityNote matches the schedule route style", () => {
  assert.equal(scheduledActivityNote("2026-12-22", "10:30:00", "booked"), "Scheduled for 2026-12-22 at 10:30 (quote accepted)")
  assert.match(scheduledActivityNote("2026-12-22", "10:30:00", "failed"), /Cal\.com sync failed - CRM-only/)
  assert.equal(scheduledActivityNote("2026-12-22", null, "not_applicable"), "Scheduled for 2026-12-22 (quote accepted)")
})

test("ownerAcceptedText is short, readable and GSM-7", () => {
  const withTime = ownerAcceptedText({
    clientName: "John Fletcher",
    total: 249,
    serviceNames: ["Window Cleaning"],
    appointment: { date: "2026-12-22", time: "10:30:00" },
  })
  assert.equal(withTime, "Dr. Squeegee: John Fletcher accepted. $249.00, Window Cleaning, Tue, 12/22 at 10:30 AM.")
  assert.ok(isGsm7(withTime))
  const noTime = ownerAcceptedText({ clientName: "John Fletcher", total: 249, serviceNames: [], appointment: null })
  assert.equal(noTime, "Dr. Squeegee: John Fletcher accepted. $249.00. No time set yet.")
  assert.ok(isGsm7(noTime))
})

test("invoiceOnAccept template does not claim the job already happened", () => {
  const msg = smsTemplates.invoiceOnAccept("John Fletcher", "tok123")
  assert.ok(!/thanks for having us out/i.test(msg.body))
  assert.match(msg.body, /invoice and secure payment link/)
  assert.match(msg.body, /Reply STOP to opt out/)
  assert.ok(isGsm7(msg.body))
  assert.equal(msg.link, "https://www.drsqueegeeclt.com/q/tok123")
  // The post-job wording stays for the parser's caller.
  assert.match(smsTemplates.invoice("John", "t").body, /Thanks for having us out/)
})

test("liveAppointment ignores missing and past dates, keeps today and date-only", () => {
  const today = "2026-12-19"
  assert.equal(liveAppointment(null, today), null)
  assert.equal(liveAppointment({ appointment_date: null }, today), null)
  assert.equal(liveAppointment({ appointment_date: "2026-12-18", appointment_time: "10:30:00" }, today), null)
  assert.deepEqual(liveAppointment({ appointment_date: today, appointment_time: null }, today), { date: today, time: null })
  assert.deepEqual(liveAppointment({ appointment_date: "2026-12-22", appointment_time: "10:30:00" }, today), {
    date: "2026-12-22",
    time: "10:30:00",
  })
})
