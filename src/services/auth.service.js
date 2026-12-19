import bcrypt from 'bcryptjs'
import { eq, and, isNull } from 'drizzle-orm'
import db from '../config/database.js'
import { pharmacy as pharmacyTable, pharmacyLogos, users, category, subscriptions, superAdmins } from '../db/schema.js'
import { signToken, signRefreshToken, signResetToken, decodeResetToken, verifyResetToken } from '../config/jwt.js'
import { sendMail, passwordResetEmail, newRegistrationEmail, welcomeEmail } from '../config/mailer.js'
import { createAuditLog } from '../utils/audit.js'
import { parseImageDataUrl } from '../utils/image.js'
import { accountExistsForPharmacyName } from '../db/helpers.js'
import { notif } from '../utils/notification.js'
import { notifySuperAdmins } from './superNotification.service.js'
import { TRIAL_DAYS, DEFAULT_PLAN, CURRENCY, currentPeriodStart } from '../utils/subscription.js'
import { countryFields } from '../config/countries.js'

const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '')

const meQuery = {
  columns: {
    id: true, name: true, email: true, role: true, status: true,
    phone: true, address: true, last_login: true, createdAt: true,
  },
  with: {
    pharmacy: {
      columns: { id: true, name: true, email: true, phone: true, address: true, city: true, country: true, currency: true, license_number: true, is_active: true, duty_days: true, duty_start: true, duty_end: true, opening_hours: true, latitude: true, longitude: true, logo_updated_at: true },
    },
  },
}

export async function registerPharmacyAndAdmin(data, req) {
  const {
    pharmacyName, pharmacyEmail, pharmacyPhone,
    pharmacyAddress, pharmacyCity, pharmacyCountry,
    pharmacyLicense,
    name, email, password,
  } = data

  // Check license uniqueness
  if (pharmacyLicense) {
    const existing = await db.query.pharmacy.findFirst({ where: eq(pharmacyTable.license_number, pharmacyLicense) })
    if (existing) throw { statusCode: 409, message: req.t('pharmacy.license_taken') }
  }

  const hashed = await bcrypt.hash(password, 12)

  // Create pharmacy + admin in a single transaction
  const result = await db.transaction(async (tx) => {
    // The same email cannot hold two accounts on pharmacies with the same name
    if (await accountExistsForPharmacyName(tx, email, pharmacyName)) {
      throw { statusCode: 409, message: req.t('auth.account_exists') }
    }

    const [pharmacy] = await tx.insert(pharmacyTable).values({
      name: pharmacyName,
      email: pharmacyEmail,
      phone: pharmacyPhone,
      address: pharmacyAddress,
      city: pharmacyCity,
      ...countryFields(pharmacyCountry),
      license_number: pharmacyLicense || null,
      // Usable right away during the free trial (the table defaults are PENDING / inactive)
      status: 'ACTIVE',
      is_active: true,
    }).returning()

    const [user] = await tx.insert(users).values({
      name,
      email,
      password: hashed,
      role: 'ADMIN',
      status: 'ACTIVE',
      pharmacyId: pharmacy.id,
    }).returning()

    // Seed default categories
    await tx.insert(category).values([
      { name: 'Analgésique',    description: 'Médicaments contre la douleur' },
      { name: 'Antibiotique',   description: 'Médicaments antibactériens' },
      { name: 'Anti-inflammatoire', description: 'Réduction de l\'inflammation' },
      { name: 'Antihypertenseur',   description: 'Traitement de l\'hypertension' },
      { name: 'Antidiabétique',     description: 'Traitement du diabète' },
      { name: 'Antihistaminique',   description: 'Traitement des allergies' },
      { name: 'Gastro-entérologie', description: 'Système digestif' },
      { name: 'Pédiatrie',          description: 'Médicaments pour enfants' },
      { name: 'Complément alimentaire', description: 'Vitamines et minéraux' },
      { name: 'Dermatologie',       description: 'Soins de la peau' },
    ]).onConflictDoNothing()

    // Start a free trial so the pharmacy is billable from day one
    const trialEnd = new Date(Date.now() + TRIAL_DAYS * 86400000)
    const [subscription] = await tx.insert(subscriptions).values({
      pharmacyId:     pharmacy.id,
      plan:           DEFAULT_PLAN,
      status:         'TRIAL',
      start_date:     new Date(),
      end_date:       trialEnd,
      trial_end_date: trialEnd,
      amount:         0,
      currency:       CURRENCY,
    }).returning()

    return { pharmacy, user, subscription }
  })

  await createAuditLog({
    action: 'REGISTER',
    entity: 'pharmacy',
    entity_id: result.pharmacy.id,
    new_values: { pharmacyName, adminEmail: email },
    userId: result.user.id,
    pharmacyId: result.pharmacy.id,
    req,
  })

  // Fire-and-forget: a mail failure must not block the registration
  notifySuperAdminsOfRegistration(result.pharmacy, result.user).catch(() => {})
  sendWelcomeEmail(result.pharmacy, result.user, result.subscription).catch(() => {})

  const { password: _, ...safeUser } = result.user
  const token        = signToken({ id: result.user.id, pharmacyId: result.pharmacy.id, role: 'ADMIN', email })
  const refreshToken = signRefreshToken({ id: result.user.id })

  // user.pharmacy as in login: the front reads the pharmacy (currency…) from the user
  return { user: { ...safeUser, pharmacy: result.pharmacy }, pharmacy: result.pharmacy, subscription: result.subscription, token, refreshToken }
}

export async function loginUser(email, password, req) {
  // An email can exist in several pharmacies: prefer an account whose pharmacy still exists
  const accounts = await db.query.users.findMany({
    where: and(eq(users.email, email), isNull(users.deletedAt)),
    with: { pharmacy: true },
  })
  const user = accounts.find(u => !u.pharmacy?.deletedAt) ?? accounts[0]

  if (!user) throw { statusCode: 401, message: req.t('auth.invalid_credentials') }

  const valid = await bcrypt.compare(password, user.password)
  if (!valid) throw { statusCode: 401, message: req.t('auth.invalid_credentials') }
  // Checked after the password, so these messages never reveal that an account exists
  if (user.pharmacy?.deletedAt) throw { statusCode: 403, message: req.t('auth.pharmacy_deleted') }
  if (user.status !== 'ACTIVE') throw { statusCode: 403, message: req.t('auth.account_inactive') }

  // Update last_login
  await db.update(users).set({ last_login: new Date() }).where(eq(users.id, user.id))

  await createAuditLog({
    action: 'LOGIN',
    entity: 'users',
    entity_id: user.id,
    userId: user.id,
    pharmacyId: user.pharmacyId,
    req,
  })

  const { password: _, ...safeUser } = user
  const token        = signToken({ id: user.id, pharmacyId: user.pharmacyId, role: user.role, email: user.email })
  const refreshToken = signRefreshToken({ id: user.id })

  return { user: safeUser, token, refreshToken }
}

export async function changePassword(userId, currentPassword, newPassword, req) {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) })
  if (!user) throw { statusCode: 404, message: req.t('user.not_found') }

  const valid = await bcrypt.compare(currentPassword, user.password)
  if (!valid) throw { statusCode: 400, message: req.t('auth.current_password_wrong') }

  const hashed = await bcrypt.hash(newPassword, 12)
  await db.update(users).set({ password: hashed }).where(eq(users.id, userId))

  await createAuditLog({
    action: 'CHANGE_PASSWORD',
    entity: 'users',
    entity_id: userId,
    userId,
    pharmacyId: user.pharmacyId,
    req,
  })
}

async function notifySuperAdminsOfRegistration(pharmacy, admin) {
  // In-app first: it must exist even if the email fails
  await notifySuperAdmins({
    ...notif('new_registration', { pharmacy: pharmacy.name, admin: admin.name, email: admin.email, city: pharmacy.city }),
    type:    'SUCCESS',
    link:    '/super/pharmacies',
    pharmacyId: pharmacy.id,
  })

  const recipients = await db.query.superAdmins.findMany({
    where: eq(superAdmins.is_active, true),
    columns: { email: true },
  })
  if (!recipients.length) return

  await sendMail({
    to: recipients.map(r => r.email),
    ...await newRegistrationEmail({ pharmacy, admin, link: `${FRONTEND_URL}/super/pharmacies` }),
  })
}

async function sendWelcomeEmail(pharmacy, admin, subscription) {
  // Copy the pharmacy's own address when it differs from the admin's
  const cc = pharmacy.email && pharmacy.email.toLowerCase() !== admin.email.toLowerCase() ? pharmacy.email : undefined

  await sendMail({
    to: admin.email,
    cc,
    ...await welcomeEmail({ pharmacy, admin, trialEnd: subscription.trial_end_date, link: `${FRONTEND_URL}/login` }),
  })
}

export async function requestPasswordReset(email, req) {
  // An email can exist in several pharmacies: send one link per active account.
  const accounts = await db.query.users.findMany({
    where: and(eq(users.email, email), isNull(users.deletedAt), eq(users.status, 'ACTIVE')),
    with: { pharmacy: { columns: { name: true } } },
  })

  for (const user of accounts) {
    const link = `${FRONTEND_URL}/reset-password?token=${signResetToken(user.id, user.password)}`
    try {
      await sendMail({ to: user.email, ...await passwordResetEmail({ name: user.name, account: user.pharmacy.name, link }) })
    } catch {
      // Already logged by sendMail; the response stays generic to avoid revealing accounts.
      continue
    }

    await createAuditLog({
      action: 'REQUEST_PASSWORD_RESET',
      entity: 'users',
      entity_id: user.id,
      userId: user.id,
      pharmacyId: user.pharmacyId,
      req,
    })
  }
}

export async function resetPassword(token, newPassword, req) {
  const invalid = { statusCode: 400, message: req.t('auth.reset_token_invalid') }

  const payload = decodeResetToken(token)
  if (payload?.purpose !== 'reset' || !payload.id) throw invalid

  const user = await db.query.users.findFirst({ where: and(eq(users.id, payload.id), isNull(users.deletedAt)) })
  if (!user || user.status !== 'ACTIVE') throw invalid

  try { verifyResetToken(token, user.password) } catch { throw invalid }

  const hashed = await bcrypt.hash(newPassword, 12)
  await db.update(users).set({ password: hashed }).where(eq(users.id, user.id))

  await createAuditLog({
    action: 'RESET_PASSWORD',
    entity: 'users',
    entity_id: user.id,
    userId: user.id,
    pharmacyId: user.pharmacyId,
    req,
  })
}

export async function updateMe(userId, data, req) {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) })
  if (!user) throw { statusCode: 404, message: req.t('user.not_found') }

  const { name, phone, address } = data
  await db.update(users).set({ name, phone, address }).where(eq(users.id, userId))
  const updated = await getMe(userId)

  await createAuditLog({
    action: 'UPDATE',
    entity: 'users',
    entity_id: userId,
    old_values: { name: user.name, phone: user.phone, address: user.address },
    new_values: { name, phone, address },
    userId,
    pharmacyId: user.pharmacyId,
    req,
  })

  return updated
}

export async function updatePharmacyInfo(pharmacyId, { name, email, phone, address, city }, req) {
  const values = {
    name:    name.trim(),
    email:   email?.trim()   || null,
    phone:   phone?.trim()   || null,
    address: address?.trim() || null,
    city:    city?.trim()    || null,
  }
  const [updated] = await db.update(pharmacyTable)
    .set(values)
    .where(eq(pharmacyTable.id, pharmacyId))
    .returning({
      id:      pharmacyTable.id,
      name:    pharmacyTable.name,
      email:   pharmacyTable.email,
      phone:   pharmacyTable.phone,
      address: pharmacyTable.address,
      city:    pharmacyTable.city,
    })
  if (!updated) throw { statusCode: 404, message: req.t('pharmacy.not_found') }

  await createAuditLog({
    action: 'UPDATE',
    entity: 'pharmacy',
    entity_id: pharmacyId,
    new_values: values,
    userId: req.user.id,
    pharmacyId,
    req,
  })

  return updated
}

export async function updateDuty(pharmacyId,{ dutyDays, dutyStart = null, dutyEnd = null }, req) {
  const values = {
    duty_days:  [...new Set(dutyDays)].sort((a, b) => a - b),
    duty_start: dutyStart,
    duty_end:   dutyEnd,
  }
  const [updated] = await db.update(pharmacyTable)
    .set(values)
    .where(eq(pharmacyTable.id, pharmacyId))
    .returning({
      id:         pharmacyTable.id,
      duty_days:  pharmacyTable.duty_days,
      duty_start: pharmacyTable.duty_start,
      duty_end:   pharmacyTable.duty_end,
    })
  if (!updated) throw { statusCode: 404, message: req.t('pharmacy.not_found') }

  await createAuditLog({
    action: 'UPDATE',
    entity: 'pharmacy',
    entity_id: pharmacyId,
    new_values: values,
    userId: req.user.id,
    pharmacyId,
    req,
  })

  return updated
}

export async function updateOpeningHours(pharmacyId, { hours }, req) {
  const days = hours
    .map(({ day, open, close, break_start, break_end }) => ({
      day, open, close, break_start: break_start ?? null, break_end: break_end ?? null,
    }))
    .sort((a, b) => a.day - b.day)
  const values = { opening_hours: days.length ? days : null }

  const [updated] = await db.update(pharmacyTable)
    .set(values)
    .where(eq(pharmacyTable.id, pharmacyId))
    .returning({ id: pharmacyTable.id, opening_hours: pharmacyTable.opening_hours })
  if (!updated) throw { statusCode: 404, message: req.t('pharmacy.not_found') }

  await createAuditLog({
    action: 'UPDATE',
    entity: 'pharmacy',
    entity_id: pharmacyId,
    new_values: values,
    userId: req.user.id,
    pharmacyId,
    req,
  })

  return updated
}

export async function updateLocation(pharmacyId, { latitude = null, longitude = null }, req) {
  const values = { latitude, longitude }
  const [updated] = await db.update(pharmacyTable)
    .set(values)
    .where(eq(pharmacyTable.id, pharmacyId))
    .returning({
      id:        pharmacyTable.id,
      latitude:  pharmacyTable.latitude,
      longitude: pharmacyTable.longitude,
    })
  if (!updated) throw { statusCode: 404, message: req.t('pharmacy.not_found') }

  await createAuditLog({
    action: 'UPDATE',
    entity: 'pharmacy',
    entity_id: pharmacyId,
    new_values: values,
    userId: req.user.id,
    pharmacyId,
    req,
  })

  return updated
}

export async function getMe(userId) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
    ...meQuery,
  })
  return user ?? null
}

export async function updateLogo(pharmacyId, dataUrl, req) {
  const { mime, data, bytes } = parseImageDataUrl(dataUrl)

  const now = new Date()
  await db.transaction(async (tx) => {
    await tx.insert(pharmacyLogos)
      .values({ pharmacyId, mime, data })
      .onConflictDoUpdate({ target: pharmacyLogos.pharmacyId, set: { mime, data, updatedAt: now } })
    await tx.update(pharmacyTable).set({ logo_updated_at: now }).where(eq(pharmacyTable.id, pharmacyId))
  })

  await createAuditLog({
    action: 'UPDATE_LOGO',
    entity: 'pharmacy',
    entity_id: pharmacyId,
    new_values: { mime, bytes },
    userId: req.user.id,
    pharmacyId,
    req,
  })

  return { logo_updated_at: now }
}

export async function deleteLogo(pharmacyId, req) {
  await db.transaction(async (tx) => {
    await tx.delete(pharmacyLogos).where(eq(pharmacyLogos.pharmacyId, pharmacyId))
    await tx.update(pharmacyTable).set({ logo_updated_at: null }).where(eq(pharmacyTable.id, pharmacyId))
  })

  await createAuditLog({
    action: 'DELETE_LOGO',
    entity: 'pharmacy',
    entity_id: pharmacyId,
    userId: req.user.id,
    pharmacyId,
    req,
  })

  return { logo_updated_at: null }
}

/**
 * The pharmacy's own subscription, for its "Subscription" card and the topbar countdown.
 * period_start = activation of the latest subscription/renewal (drives the card's progress bar).
 * Payment history is only returned to ADMIN users (amounts are billing data).
 */
export async function getMySubscription(pharmacyId, role) {
  if (!pharmacyId) return null
  const sub = await db.query.subscriptions.findFirst({
    where: eq(subscriptions.pharmacyId, pharmacyId),
    columns: { id: true, plan: true, status: true, start_date: true, end_date: true, trial_end_date: true, amount: true, currency: true },
    with: { payments: {
      columns: { id: true, amount: true, currency: true, method: true, reference: true, paid_at: true, period_start: true, period_end: true },
      orderBy: (p, { desc }) => [desc(p.paid_at)],
    } },
  })
  if (!sub) return null

  // Activation of the latest subscription/renewal → end_date (same rule as the SuperAdmin views)
  const now         = Date.now()
  const periodStart = currentPeriodStart(sub)

  // Payment history is billing data: ADMIN only
  const { payments, ...rest } = sub

  const msLeft   = new Date(sub.end_date) - now
  const expired  = msLeft <= 0
  return {
    ...rest,
    ...(role === 'ADMIN' ? { payments } : {}),
    period_start: periodStart,
    // A TRIAL/ACTIVE past its end is expired even before the hourly job flags it
    status:    expired && ['TRIAL', 'ACTIVE'].includes(sub.status) ? 'EXPIRED' : sub.status,
    days_left: expired ? 0 : Math.ceil(msLeft / 86400000),
  }
}
