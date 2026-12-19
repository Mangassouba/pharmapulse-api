import { body } from 'express-validator'
import { COUNTRY_CODES } from '../config/countries.js'

export const registerValidator = [
  body('pharmacyName').trim().notEmpty().withMessage('validation.required').isLength({ max: 100 }),
  body('pharmacyEmail').optional().isEmail().withMessage('validation.invalid_email'),
  body('pharmacyCity').optional().trim().isLength({ max: 100 }),
  body('pharmacyCountry').optional({ checkFalsy: true }).trim().toUpperCase().isIn(COUNTRY_CODES).withMessage('validation.invalid_country'),
  body('name').trim().notEmpty().withMessage('validation.required').isLength({ min: 2, max: 100 }),
  body('email').isEmail().withMessage('validation.invalid_email').normalizeEmail(),
  body('password').isLength({ min: 6 }).withMessage('validation.password_min'),
]

export const loginValidator = [
  body('email').isEmail().withMessage('validation.invalid_email').normalizeEmail(),
  body('password').notEmpty().withMessage('validation.required'),
]

export const forgotPasswordValidator = [
  body('email').isEmail().withMessage('validation.invalid_email').normalizeEmail(),
]

export const resetPasswordValidator = [
  body('token').notEmpty().withMessage('validation.required'),
  body('newPassword').isLength({ min: 6 }).withMessage('validation.password_min'),
]

export const updateMeValidator = [
  body('name').trim().notEmpty().withMessage('validation.required').isLength({ min: 2, max: 100 }),
  body('phone').optional({ checkFalsy: true }).trim().isLength({ max: 30 }),
  body('address').optional({ checkFalsy: true }).trim().isLength({ max: 255 }),
]

// Pharmacy information editable by its admin (country/currency and license stay with the super admin)
export const pharmacyInfoValidator = [
  body('name').trim().notEmpty().withMessage('validation.required').isLength({ min: 2, max: 150 }),
  body('email').optional({ checkFalsy: true }).trim().isEmail().withMessage('validation.invalid_email'),
  body('phone').optional({ checkFalsy: true }).trim().isLength({ max: 30 }),
  body('address').optional({ checkFalsy: true }).trim().isLength({ max: 255 }),
  body('city').optional({ checkFalsy: true }).trim().isLength({ max: 100 }),
]

const HHMM =/^([01]\d|2[0-3]):[0-5]\d$/

export const dutyValidator = [
  body('dutyDays').isArray({ max: 7 }).withMessage('validation.invalid'),
  body('dutyDays.*').isInt({ min: 0, max: 6 }).withMessage('validation.invalid_choice').toInt(),
  body('dutyStart').optional({ values: 'null' }).matches(HHMM).withMessage('validation.invalid_time'),
  body('dutyEnd').optional({ values: 'null' }).matches(HHMM).withMessage('validation.invalid_time'),
  body('dutyEnd').custom((end, { req }) => {
    const start = req.body.dutyStart ?? null
    if ((start === null) !== ((end ?? null) === null)) throw new Error('validation.duty_both_or_none')
    if (start !== null && start === end) throw new Error('validation.duty_same_time')
    return true
  }),
]

const toMinutes = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m }

// One entry per open day: { day, open, close, break_start, break_end }. An empty list clears the schedule.
// close < open ends the next day; close = open means 24h. The break is optional, strictly inside the opening.
export const openingHoursValidator = [
  body('hours').isArray({ max: 7 }).withMessage('validation.invalid').bail().custom(hours => {
    const days = new Set()
    for (const h of hours) {
      if (!Number.isInteger(h?.day) || h.day < 0 || h.day > 6 || days.has(h.day)) throw new Error('validation.invalid')
      days.add(h.day)
      const isTime = v => typeof v === 'string' && HHMM.test(v)
      if (!isTime(h.open) || !isTime(h.close)) throw new Error('validation.invalid_time')

      const breakStart = h.break_start ?? null
      const breakEnd   = h.break_end ?? null
      if (breakStart === null && breakEnd === null) continue
      if (!isTime(breakStart) || !isTime(breakEnd)) throw new Error('validation.invalid_time')
      const sinceOpen = v => (toMinutes(v) - toMinutes(h.open) + 1440) % 1440
      const length    = sinceOpen(h.close) || 1440
      if (!(sinceOpen(breakStart) > 0 && sinceOpen(breakStart) < sinceOpen(breakEnd) && sinceOpen(breakEnd) < length)) {
        throw new Error('validation.break_outside_hours')
      }
    }
    return true
  }),
]

export const changePasswordValidator = [
  body('currentPassword').notEmpty().withMessage('validation.required'),
  body('newPassword').isLength({ min: 6 }).withMessage('validation.password_min'),
]

// Both coordinates, or both null to clear the position
export const locationValidator = [
  body('latitude').optional({ values: 'null' }).isFloat({ min: -90, max: 90 }).withMessage('validation.invalid').toFloat(),
  body('longitude').optional({ values: 'null' }).isFloat({ min: -180, max: 180 }).withMessage('validation.invalid').toFloat(),
  body('longitude').custom((lng, { req }) => {
    if (((req.body.latitude ?? null) === null) !== ((lng ?? null) === null)) throw new Error('validation.location_both_or_none')
    return true
  }),
]
