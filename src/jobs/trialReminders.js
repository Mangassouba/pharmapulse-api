import { eq, and, gt, lte, isNull, inArray } from 'drizzle-orm'
import db from '../config/database.js'
import { subscriptions, users, auditLogs, notifications } from '../db/schema.js'
import { sendMail, trialExpiringEmail, subscriptionExpiringEmail } from '../config/mailer.js'
import { createAuditLog } from '../utils/audit.js'
import { notifySuperAdmins } from '../services/superNotification.service.js'
import { TRIAL_REMINDER_DAYS } from '../utils/subscription.js'
import logger from '../config/logger.js'
import { notif } from '../utils/notification.js'

const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '')
const INTERVAL_MS  = 60 * 60 * 1000 // hourly
const DAY_MS       = 86400000
const STAGES       = [...TRIAL_REMINDER_DAYS].sort((a, b) => a - b)

// Per status: audit action prefix, email template, notification keys (pharmacy / SuperAdmin)
const KINDS = {
  TRIAL:  { action: 'TRIAL_REMINDER',   email: trialExpiringEmail,        key: 'trial_ending',        superKey: 'super_trial_ending' },
  ACTIVE: { action: 'RENEWAL_REMINDER', email: subscriptionExpiringEmail, key: 'subscription_ending', superKey: 'super_subscription_ending' },
}

/**
 * Email the pharmacy admins of every trial or paid subscription ending within the largest
 * reminder window. Each stage (J-7, J-1…) is sent once per subscription end date; sent stages
 * are recorded in the audit log (not user-deletable), so restarts and hourly runs never resend,
 * while a renewed subscription (same row, later end date) gets its reminders again.
 */
export async function runTrialReminders() {
  const now = new Date()
  const subs = await db.query.subscriptions.findMany({
    where: and(
      inArray(subscriptions.status, Object.keys(KINDS)),
      gt(subscriptions.end_date, now),
      lte(subscriptions.end_date, new Date(now.getTime() + STAGES.at(-1) * DAY_MS)),
    ),
    with: { pharmacy: { columns: { id: true, name: true, email: true, deletedAt: true } } },
  })

  let sent = 0
  for (const sub of subs) {
    if (!sub.pharmacy || sub.pharmacy.deletedAt) continue

    const kind     = KINDS[sub.status]
    const daysLeft = Math.ceil((sub.end_date - now) / DAY_MS)
    const stage    = STAGES.find(s => daysLeft <= s)
    const action   = `${kind.action}_J${stage}`

    const logs = await db.query.auditLogs.findMany({
      where: and(eq(auditLogs.action, action), eq(auditLogs.entity, 'subscriptions'), eq(auditLogs.entity_id, sub.id)),
      columns: { new_values: true },
    })
    const endTime = new Date(sub.end_date).getTime()
    if (logs.some(l => new Date(l.new_values?.end_date).getTime() === endTime)) continue

    const admins = await db.query.users.findMany({
      where: and(eq(users.pharmacyId, sub.pharmacyId), eq(users.role, 'ADMIN'), eq(users.status, 'ACTIVE'), isNull(users.deletedAt)),
      columns: { name: true, email: true },
    })
    if (!admins.length) continue

    const adminEmails = admins.map(a => a.email.toLowerCase())
    const cc = sub.pharmacy.email && !adminEmails.includes(sub.pharmacy.email.toLowerCase()) ? sub.pharmacy.email : undefined

    try {
      await sendMail({
        to: admins.map(a => a.email),
        cc,
        ...await kind.email({ pharmacy: sub.pharmacy, daysLeft, endDate: sub.end_date, link: `${FRONTEND_URL}/app/parametres` }),
      })
    } catch {
      continue // already logged by sendMail; retried on the next run
    }

    const tomorrow = daysLeft <= 1 ? '_tomorrow' : ''
    await db.insert(notifications).values({
      pharmacyId: sub.pharmacyId,
      ...notif(kind.key + tomorrow, { days: daysLeft, end_date: sub.end_date }),
      type:    'INFO',
    })

    // Heads-up for the SuperAdmin, to follow up with the pharmacy before the end date
    await notifySuperAdmins({
      ...notif(kind.superKey + tomorrow, { days: daysLeft, pharmacy: sub.pharmacy.name, end_date: sub.end_date }),
      type:    'WARNING',
      link:    '/super/pharmacies',
      pharmacyId: sub.pharmacyId,
    })

    await createAuditLog({
      action,
      entity: 'subscriptions',
      entity_id: sub.id,
      new_values: { daysLeft, end_date: sub.end_date },
      pharmacyId: sub.pharmacyId,
    })
    sent++
  }

  if (sent) logger.info(`Rappels de fin d'abonnement envoyés : ${sent}`)
  return sent
}

/**
 * Flag TRIAL/ACTIVE subscriptions past their end date as EXPIRED, so statuses and the
 * SuperAdmin views stay truthful (access itself is already cut by requireActivePharmacy).
 */
export async function expireSubscriptions() {
  const expired = await db.update(subscriptions)
    .set({ status: 'EXPIRED' })
    .where(and(inArray(subscriptions.status, ['TRIAL', 'ACTIVE']), lte(subscriptions.end_date, new Date())))
    .returning({ id: subscriptions.id })
  if (expired.length) logger.info(`Abonnements expirés : ${expired.length}`)
  return expired.length
}

let running = false

async function tick() {
  if (running) return
  running = true
  try { await expireSubscriptions(); await runTrialReminders() }
  catch (err) { logger.error(`Rappels de fin d'abonnement: ${err.message}`) }
  finally { running = false }
}

export function startTrialReminderJob() {
  tick()
  setInterval(tick, INTERVAL_MS).unref()
}
