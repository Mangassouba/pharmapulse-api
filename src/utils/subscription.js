export const TRIAL_DAYS    = 15
export const DEFAULT_PLAN  = 'STARTER'
export const CURRENCY      = 'MRU'
export const MONTHLY_PRICE = 1500
export const DURATIONS     = [1, 2, 5, 8, 12] // months

export function subscriptionAmount(months) {
  return months * MONTHLY_PRICE
}
export const TRIAL_REMINDER_DAYS = [7, 1] // reminder emails sent N days before the trial ends

// Mobile-money payment details, shown in the welcome email (same values as the front: src/config/payment.js)
export const PAYMENT_NUMBER  = '44896920'
export const PAYMENT_METHODS = ['Bankily', 'Masrvi']

/**
 * Start of the subscription period running now: the activation of the latest subscription or
 * renewal (paid_at of the latest payment, i.e. when the SuperAdmin recorded it), up to end_date.
 * A trial or a subscription without payment starts at its start_date.
 * `sub.payments` needs at least `paid_at`.
 */
export function currentPeriodStart(sub) {
  const latest = (sub.payments || []).reduce((a, p) => (!a || new Date(p.paid_at) > new Date(a.paid_at) ? p : a), null)
  return latest?.paid_at ?? sub.start_date
}
