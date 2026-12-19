import { test } from "node:test"
import assert from "node:assert/strict"
import {
  OWNER_NOTICE_START,
  acceptOutcomeFromResult,
  acceptTextsSummary,
  firstCustomersTexted,
  kindLabel,
  ownerNoticeText,
  shouldNotifyOwner,
} from "./owner-notice.ts"
import { isGsm7 } from "./gsm7.ts"

const OWNER = "9802428048"
const row = (phone10: string, created_at: string) => ({ phone10, created_at })
const day = (d: number, h = 12) => `2026-12-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00-05:00`

test("first five distinct customers, ordered by their first message", () => {
  const rows = [
    row("7040000006", day(25)),
    row("7040000001", day(20)),
    row("7040000002", day(21)),
    row("7040000001", day(22)), // repeat customer, not a new one
    row("7040000003", day(23)),
    row("7040000004", day(24)),
    row("7040000005", day(24, 13)),
  ]
  assert.deepEqual(firstCustomersTexted(rows, OWNER), [
    "7040000001", "7040000002", "7040000003", "7040000004", "7040000005",
  ])
})

test("a customer inside the first five is notified on every message, the sixth never", () => {
  const rows = [
    ...["1", "2", "3", "4", "5"].map((n, i) => row(`704000000${n}`, day(20 + i))),
    row("7040000001", day(26)),
    row("7040000006", day(27)),
  ]
  assert.equal(shouldNotifyOwner(rows, "7040000001", OWNER), true)
  assert.equal(shouldNotifyOwner(rows, "7040000005", OWNER), true)
  assert.equal(shouldNotifyOwner(rows, "7040000006", OWNER), false)
})

test("the owner's own number is never counted or notified", () => {
  const rows = [row(OWNER, day(20)), row("7040000001", day(21))]
  assert.equal(shouldNotifyOwner(rows, OWNER, OWNER), false)
  assert.deepEqual(firstCustomersTexted(rows, OWNER), ["7040000001"])
})

test("messages before the start constant do not use up a slot", () => {
  const rows = [
    row("7040000001", "2026-12-18T23:59:00-05:00"),
    row("7040000002", "2026-12-19T00:00:00-05:00"),
  ]
  assert.equal(OWNER_NOTICE_START, "2026-12-19T00:00:00-05:00")
  assert.deepEqual(firstCustomersTexted(rows, OWNER), ["7040000002"])
  assert.equal(shouldNotifyOwner(rows, "7040000001", OWNER), false)
})

test("a phone with no logged sent row is not notified", () => {
  assert.equal(shouldNotifyOwner([], "7040000001", OWNER), false)
})

test("notice text: name and number, or number alone, GSM-7", () => {
  const withName = ownerNoticeText({ name: "John Fletcher", phone10: "7043090457", kind: "reminder" })
  assert.equal(withName, "Customer texted: John Fletcher (704-309-0457) - appointment reminder.")
  assert.equal(ownerNoticeText({ name: null, phone10: "7043090457", kind: "reminder" }), "Customer texted: 704-309-0457 - appointment reminder.")
  assert.ok(isGsm7(withName))
})

test("kindLabel falls back sensibly", () => {
  assert.equal(kindLabel("receipt"), "receipt")
  assert.equal(kindLabel("rebook_house_wash"), "rebook house wash text")
  assert.equal(kindLabel(""), "text")
})

const sent = { status: "sent" } as const
const blocked = { status: "not_sent", reason: "no consent" } as const

test("accept summary: both texted", () => {
  assert.equal(
    acceptTextsSummary({ firstName: "John", hasAppointment: true, appointmentText: sent, invoiceText: sent }),
    "John was texted the appointment time and invoice."
  )
})

test("accept summary: none texted names the reason", () => {
  assert.equal(
    acceptTextsSummary({ firstName: "John", hasAppointment: true, appointmentText: blocked, invoiceText: blocked }),
    "John was NOT texted: no consent."
  )
})

test("accept summary: mixed and test mode are stated truthfully", () => {
  assert.equal(
    acceptTextsSummary({ firstName: "John", hasAppointment: false, appointmentText: sent, invoiceText: { status: "not_sent", reason: "send failed" } }),
    "John was texted the confirmation but NOT the invoice (send failed)."
  )
  assert.equal(
    acceptTextsSummary({ firstName: "John", hasAppointment: true, appointmentText: { status: "test" }, invoiceText: { status: "test" } }),
    "John was NOT texted (test mode, sent to your cell instead)."
  )
  assert.ok(isGsm7(acceptTextsSummary({ firstName: "John", hasAppointment: true, appointmentText: sent, invoiceText: blocked })))
})

test("acceptOutcomeFromResult maps send results", () => {
  assert.deepEqual(acceptOutcomeFromResult({ sent: true, test: false }), { status: "sent" })
  assert.deepEqual(acceptOutcomeFromResult({ sent: true, test: true }), { status: "test" })
  assert.deepEqual(acceptOutcomeFromResult({ sent: false, test: false, reason: "opted out" }), { status: "not_sent", reason: "opted out" })
  assert.deepEqual(acceptOutcomeFromResult(null), { status: "not_sent", reason: "send failed" })
})

test("accept summary leaves out an invoice text that was never attempted", () => {
  assert.equal(
    acceptTextsSummary({ firstName: "John", hasAppointment: true, appointmentText: sent, invoiceText: null }),
    "John was texted the appointment time."
  )
})

test("notice says when the link half failed", () => {
  assert.match(ownerNoticeText({ name: "John", phone10: "7043090457", kind: "quote_ready", linkFailed: true }), /quote link\. The link itself did NOT send\.$/)
})

test("an invoice text whose link half failed is not reported as sent", () => {
  assert.deepEqual(acceptOutcomeFromResult({ sent: true, test: false, linkResult: { sent: false } }), {
    status: "not_sent",
    reason: "link did not send",
  })
  assert.deepEqual(acceptOutcomeFromResult({ sent: true, test: false, linkResult: { sent: true } }), { status: "sent" })
})
