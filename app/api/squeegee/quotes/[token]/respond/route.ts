import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import Stripe from 'stripe'
import { apptCalendarUrl, smsInvoiceOnAccept, smsQuoteAccepted } from '@/lib/squeegee/sms-events'
import { formatApptLabel } from '@/lib/squeegee/sms-templates'
import { recordConsentByPhone, sendSms } from '@/lib/squeegee/sms'
import { buildEasternISOString, createJobBooking } from '@/lib/squeegee/calcom'
import { sendQuoteAcceptedEmail } from '@/lib/squeegee/email'
import {
  needsCalBooking,
  ownerAcceptedText,
  scheduledActivityNote,
  statusOnAccept,
  type CalendarOutcome,
} from '@/lib/squeegee/accept'

// Anthony's cell - same default as the crew status alert.
const OWNER_PHONE = process.env.OWNER_PHONE ?? '+19802428048'

function getAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

function getStripe() {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: '2026-02-25.clover',
  })
}

type QuoteAction = 'accepted' | 'declined' | 'help'

interface QuoteService {
  name: string
  price: number
}

interface SqueegeeQuote {
  id: string
  token: string
  job_id: string | null
  client_name: string
  client_phone: string | null
  client_email: string | null
  address: string
  services: QuoteService[]
  total_price: number
  status: string
  client_response_at: string | null
  created_at: string
}

const ACTION_EMOJI: Record<QuoteAction, string> = {
  accepted: '✅',
  declined: '❌',
  help: '💬',
}

const ACTION_LABEL: Record<QuoteAction, string> = {
  accepted: 'Quote Accepted!',
  declined: 'Quote Declined',
  help: 'Client Has Questions',
}

async function createInvoiceForQuote(quote: SqueegeeQuote) {
  const supabase = getAdmin()

  // Generate invoice number
  const { count } = await supabase
    .from('squeegee_invoices')
    .select('*', { count: 'exact', head: true })
  const sequence = (count ?? 0) + 1001
  const invoiceNumber = `INV-${new Date().getFullYear()}-${String(sequence).padStart(4, '0')}`

  // No Stripe payment link anymore: the customer pays on OUR branded /q page
  // (embedded pay card, Apple Pay active on drsqueegeeclt.com). The webhook's
  // payment_intent.succeeded path marks the invoice paid. Legacy invoices with
  // old payment links keep working via the checkout.session.completed path.
  const serviceNames = quote.services.map((s) => s.name).join(', ')

  // Due in 7 days
  const dueDate = new Date()
  dueDate.setDate(dueDate.getDate() + 7)

  // Save invoice
  const { data: invoice, error: invoiceError } = await supabase
    .from('squeegee_invoices')
    .insert({
      job_id: quote.job_id,
      quote_id: quote.id,
      invoice_number: invoiceNumber,
      amount: Number(quote.total_price),
      due_date: dueDate.toISOString().split('T')[0],
      notes: `Auto-generated from accepted quote. Services: ${serviceNames}`,
      status: 'sent',
      stripe_payment_link: null,
    })
    .select()
    .single()

  if (invoiceError) {
    console.error('Auto-invoice creation failed:', invoiceError)
    return null
  }

  // Log activity
  if (quote.job_id) {
    await supabase.from('squeegee_activity').insert({
      job_id: quote.job_id,
      type: 'invoice_created',
      note: `Invoice ${invoiceNumber} auto-generated for $${Number(quote.total_price).toFixed(2)}`,
    })
  }

  return {
    invoiceId: invoice.id,
    invoiceNumber,
    amount: Number(quote.total_price),
    // Customer pays on the branded quote page (embedded pay card).
    paymentUrl: `https://www.drsqueegeeclt.com/q/${quote.token}`,
  }
}

interface AcceptOutcome {
  appointment: { date: string; time: string | null } | null
  textSent: boolean
  emailSent: boolean
  hasEmail: boolean
  calendar: CalendarOutcome
}

async function sendSlackNotification(
  quote: SqueegeeQuote,
  action: QuoteAction,
  invoiceInfo?: { invoiceNumber: string; paymentUrl: string; amount?: number; invoiceId?: string } | null,
  outcome?: AcceptOutcome
) {
  const services = Array.isArray(quote.services) ? quote.services : []
  const serviceNames = services.map((s: QuoteService) => s.name).join(', ')
  const emoji = ACTION_EMOJI[action]
  const label = ACTION_LABEL[action]

  let text = `${emoji} *${label}*\n*Client:* ${quote.client_name}\n*Address:* ${quote.address}\n*Services:* ${serviceNames}\n*Total:* $${Number(quote.total_price).toFixed(2)}`

  if (action === 'accepted' && outcome) {
    const { appointment, textSent, emailSent, hasEmail, calendar } = outcome
    const scheduleLine = `Schedule this job${quote.job_id ? `: https://www.drsqueegeeclt.com/crm/jobs/${quote.job_id}` : ' in /crm/jobs'}.`
    if (appointment) {
      text += `\n\n📅 Scheduled for ${formatApptLabel(appointment.date, appointment.time)}.`
    } else {
      text += `\n\n📅 No appointment time yet. ${scheduleLine}`
    }
    if (textSent) {
      text += `\n✅ Customer text went out.`
    } else {
      // No consent on file / opted out / send failed - nobody has told the
      // customer anything. Don't claim otherwise.
      text += `\n⚠️ Customer text did NOT go out (no consent on file, opted out, or send failed) - text them yourself: ${quote.client_phone ?? 'N/A'}.`
    }
    if (!hasEmail) {
      text += `\nℹ️ No email on file, so no email sent.`
    } else if (emailSent) {
      text += `\n✅ Customer email went out.`
    } else {
      text += `\n⚠️ Customer email did NOT go out.`
    }
    if (calendar === 'booked') {
      text += `\n✅ Calendar booking created.`
    } else if (calendar === 'existing') {
      text += `\nℹ️ Already on the calendar.`
    } else if (calendar === 'failed') {
      text += `\n⚠️ Calendar booking FAILED - add it to the calendar yourself.`
    }
    if (invoiceInfo) {
      text += `\n\n💰 *Invoice ${invoiceInfo.invoiceNumber} auto-created*\nPayment link: ${invoiceInfo.paymentUrl}`
    }
  } else if (action === 'help') {
    text += `\n\nThey have questions — reach out: ${quote.client_phone ?? 'N/A'}`
  }

  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`,
    },
    body: JSON.stringify({
      channel: 'U0ABZDLENJ1',
      text,
    }),
  })

  const result = await response.json() as { ok: boolean; error?: string }
  if (!result.ok) {
    console.error('Slack notification failed:', result.error)
  }
}

type AcceptedInvoice = { invoiceId: string; invoiceNumber: string; amount: number; paymentUrl: string } | null

interface JobRow {
  status: string | null
  appointment_date: string | null
  appointment_time: string | null
  service_type: string | null
  client_name: string | null
  address: string | null
  price: number | null
  notes: string | null
  cal_booking_uid: string | null
  google_calendar_event_id: string | null
}

// Accepting a quote with an appointment already on the job means it IS
// scheduled (owner's rule). Sets the job status, books Cal.com when needed
// (best effort), and logs activity. Never throws.
async function scheduleJobOnAccept(
  supabase: ReturnType<typeof getAdmin>,
  jobId: string,
  job: JobRow | null
): Promise<CalendarOutcome> {
  try {
    if (!job) return 'not_applicable'
    const target = statusOnAccept(job.status, job.appointment_date)
    if (target === null) return 'not_applicable'

    let calendar: CalendarOutcome = 'not_applicable'
    let bookingUid: string | null = null
    if (target === 'scheduled' && job.appointment_date) {
      if (job.cal_booking_uid || job.google_calendar_event_id) {
        calendar = 'existing'
      } else if (needsCalBooking(job) && job.appointment_time) {
        calendar = 'failed'
        try {
          const time = job.appointment_time.length === 5 ? `${job.appointment_time}:00` : job.appointment_time
          const notesParts = [
            job.address,
            job.price != null ? `$${Number(job.price).toFixed(2)}` : null,
            job.notes || null,
          ].filter(Boolean)
          const booking = await createJobBooking({
            title: `${job.client_name} \u2014 ${job.service_type}`,
            start: buildEasternISOString(job.appointment_date, time),
            clientName: job.client_name ?? '',
            notes: notesParts.join(' \u2014 '),
          })
          bookingUid = booking?.uid ?? null
          if (bookingUid) calendar = 'booked'
        } catch (err) {
          console.error('[respond] Cal.com booking threw (continuing CRM-only):', err)
        }
      }
    }

    await supabase
      .from('squeegee_jobs')
      .update({ status: target, ...(bookingUid ? { cal_booking_uid: bookingUid } : {}) })
      .eq('id', jobId)

    if (target === 'scheduled' && job.appointment_date) {
      await supabase.from('squeegee_activity').insert({
        job_id: jobId,
        type: 'scheduled',
        note: scheduledActivityNote(job.appointment_date, job.appointment_time, calendar),
      })
    }
    return calendar
  } catch (err) {
    console.error('[respond] schedule on accept failed:', err)
    return 'failed'
  }
}

// Everything that happens when a quote is accepted. Each side effect is
// isolated: a failure never blocks the customer's accept, and the outcome
// reports truthfully what went through. Independent work runs in parallel;
// the customer texts stay ordered (appointment first, then invoice).
async function handleAccepted(
  supabase: ReturnType<typeof getAdmin>,
  quote: SqueegeeQuote
): Promise<AcceptOutcome & { invoice: AcceptedInvoice }> {
  // Tapping Accept is an opt-in (disclosure sits next to the button) - record
  // consent so confirmations/reminders flow without a "reply YES" step.
  await recordConsentByPhone(quote.client_phone, 'accept').catch(() => {})

  let job: JobRow | null = null
  if (quote.job_id) {
    const { data } = await supabase
      .from('squeegee_jobs')
      .select(
        'status, appointment_date, appointment_time, service_type, client_name, address, price, notes, cal_booking_uid, google_calendar_event_id'
      )
      .eq('id', quote.job_id)
      .single()
    job = (data as JobRow | null) ?? null
  }
  const appointment = job?.appointment_date
    ? { date: job.appointment_date, time: job.appointment_time }
    : null
  const whenLabel = appointment ? formatApptLabel(appointment.date, appointment.time) : null
  const services = Array.isArray(quote.services) ? quote.services : []

  const [invoice, calendar, texts, emailSent] = await Promise.all([
    createInvoiceForQuote(quote).catch((err) => {
      console.error('Auto-invoice failed:', err)
      return null
    }),
    quote.job_id ? scheduleJobOnAccept(supabase, quote.job_id, job) : Promise.resolve<CalendarOutcome>('not_applicable'),
    (async () => {
      const textSent = await smsQuoteAccepted({
        name: quote.client_name,
        phone: quote.client_phone,
        whenLabel,
        quoteId: quote.id,
        jobId: quote.job_id,
      })
        .then((r) => r.sent)
        .catch(() => false)
      await smsInvoiceOnAccept({
        name: quote.client_name,
        phone: quote.client_phone,
        token: quote.token,
        quoteId: quote.id,
      }).catch(() => {})
      return textSent
    })(),
    (async () => {
      if (!quote.client_email) return false
      const calendarUrl = whenLabel && quote.job_id ? await apptCalendarUrl(quote.job_id) : null
      return sendQuoteAcceptedEmail({
        clientName: quote.client_name,
        clientEmail: quote.client_email,
        address: quote.address,
        services,
        total: Number(quote.total_price),
        appointment,
        calendarUrl,
        quoteUrl: `https://www.drsqueegeeclt.com/q/${quote.token}`,
      })
    })().catch(() => false),
    sendSms({
      phone: OWNER_PHONE,
      body: ownerAcceptedText({
        clientName: quote.client_name,
        total: Number(quote.total_price),
        serviceNames: services.map((s) => s.name),
        appointment,
      }),
      kind: 'quote_accepted_owner',
      relatedType: 'quote',
      relatedId: quote.id,
      force: true,
    }).catch((err) => console.error('Owner text failed:', err)),
  ])

  return {
    appointment,
    textSent: texts,
    emailSent,
    hasEmail: Boolean(quote.client_email),
    calendar,
    invoice,
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params
    const body = (await request.json()) as { action: QuoteAction }
    const { action } = body

    if (!['accepted', 'declined', 'help'].includes(action)) {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 })
    }

    const supabase = getAdmin()

    // Fetch quote first
    const { data: quote, error: fetchError } = await supabase
      .from('squeegee_quotes')
      .select('*')
      .eq('token', token)
      .single()

    if (fetchError || !quote) {
      return NextResponse.json({ error: 'Quote not found' }, { status: 404 })
    }

    // Idempotency guard: only pending/help quotes accept a response.
    // accepted/declined are terminal — repeat POSTs (double-tap, retries)
    // must not re-run status changes or spawn a second invoice + Stripe
    // payment link. 'help' stays open: a client who asked questions can
    // still accept or decline once they hear back.
    if (quote.status !== 'pending' && quote.status !== 'help') {
      return NextResponse.json({ ok: true, alreadyResponded: true })
    }
    // Repeat "I have questions" taps shouldn't re-notify.
    if (quote.status === 'help' && action === 'help') {
      return NextResponse.json({ ok: true, alreadyResponded: true })
    }

    // Update quote status. Conditional on it still being pending/help, and we
    // check a row came back: a double tap that slipped past the read above must
    // not double-book, double-invoice or double-text.
    const { data: updatedRows, error: updateError } = await supabase
      .from('squeegee_quotes')
      .update({
        status: action,
        client_response_at: new Date().toISOString(),
      })
      .eq('token', token)
      .in('status', ['pending', 'help'])
      .select('id')

    if (updateError) {
      console.error('Quote update error:', updateError)
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }
    if (!updatedRows || updatedRows.length === 0) {
      return NextResponse.json({ ok: true, alreadyResponded: true })
    }

    const typedQuote = quote as SqueegeeQuote

    if (typedQuote.job_id && action === 'declined') {
      await supabase.from('squeegee_jobs').update({ status: 'new' }).eq('id', typedQuote.job_id)
    }

    let invoiceInfo:
      | { invoiceId: string; invoiceNumber: string; amount: number; paymentUrl: string }
      | null = null
    let outcome: (AcceptOutcome & { invoice: AcceptedInvoice }) | undefined
    if (action === 'accepted') {
      outcome = await handleAccepted(supabase, typedQuote)
      invoiceInfo = outcome.invoice
    }

    // Send Slack notification (includes payment link if accepted)
    await sendSlackNotification(typedQuote, action, invoiceInfo, outcome)

    // Return invoice info so the quote page can show the pay card immediately
    // after accept, with no second round-trip.
    return NextResponse.json({
      ok: true,
      invoice: invoiceInfo
        ? {
            id: invoiceInfo.invoiceId,
            invoice_number: invoiceInfo.invoiceNumber,
            amount: invoiceInfo.amount,
          }
        : null,
    })
  } catch (err) {
    console.error('Respond quote error:', err)
    const message = err instanceof Error ? err.message : 'Internal server error'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
