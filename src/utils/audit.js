import db from '../config/database.js'
import { auditLogs } from '../db/schema.js'
import logger from '../config/logger.js'

// Never stored in the log: it is shown to the SuperAdmin (journal → pharmacy activity)
const SECRET_KEYS = ['password']

/** Copy of a logged values object without its secret fields (e.g. a full user row's password hash) */
export function stripSecrets(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return values ?? null
  const clean = { ...values }
  for (const k of SECRET_KEYS) delete clean[k]
  return clean
}

/**
 * Create an audit log entry
 */
export async function createAuditLog({ action, entity, entity_id, old_values, new_values, userId, pharmacyId, req }) {
  try {
    await db.insert(auditLogs).values({
      action,
      entity,
      entity_id,
      old_values: stripSecrets(old_values),
      new_values: stripSecrets(new_values),
      ip_address: req?.ip || null,
      user_agent: req?.get('user-agent') || null,
      userId:     userId     ?? null,
      pharmacyId: pharmacyId ?? null,
    })
  } catch (err) {
    logger.error('Audit log failed:', err)
  }
}
