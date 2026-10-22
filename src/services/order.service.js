import { eq, and, isNull, gte, lte, desc, count } from 'drizzle-orm'
import db from '../config/database.js'
import { orders, orderDetails, orderSource } from '../db/schema.js'
import { contains } from '../db/helpers.js'
import { getPaginationParams } from '../utils/response.js'
import { createAuditLog } from '../utils/audit.js'
import { mainUnitSizes } from './productUnit.service.js'

const orderWith = {
  user:      { columns: { id: true, name: true } },
  validator: { columns: { id: true, name: true } },
  details:   { with: { product: { columns: { id: true, name: true } } } },
}

export async function createOrder(pharmacyId, userId, data, req) {
  const { customer, customer_phone, customer_email, delivery_date, items } = data

  let totalAmount = 0
  // Quantities in the main unit (box) → base units (tablets) for the stock exit at pickup
  const sizes = await mainUnitSizes(db, items.map(i => i.productId))
  const detailsData = items.map(item => {
    const lineTotal = item.quantity * parseFloat(item.price)
    totalAmount += lineTotal
    return {
      productId: item.productId,
      quantity:  item.quantity,
      base_quantity: item.quantity * sizes[item.productId],
      price:     parseFloat(item.price),
      total:     lineTotal,
      unit_type: item.unit_type || null,
    }
  })

  const orderId = await db.transaction(async (tx) => {
    const [created] = await tx.insert(orders).values({
      pharmacyId,
      userId,
      customer,
      customer_phone: customer_phone || null,
      customer_email: customer_email || null,
      delivery_date:  delivery_date ? new Date(delivery_date) : null,
      total_amount:   totalAmount,
    }).returning({ id: orders.id })

    await tx.insert(orderDetails).values(detailsData.map(d => ({ ...d, orderId: created.id })))
    return created.id
  })

  const order = await db.query.orders.findFirst({ where: eq(orders.id, orderId), with: orderWith })

  await createAuditLog({
    action: 'CREATE', entity: 'orders', entity_id: order.id,
    new_values: { customer, total: totalAmount }, userId, pharmacyId, req,
  })

  return order
}

export async function getOrders(pharmacyId, query) {
  const { page, pageSize, skip, take } = getPaginationParams(query)
  const { status, search, dateFrom, dateTo } = query
  // Ignore unknown values rather than letting Postgres reject the enum cast
  const source = orderSource.enumValues.includes(query.source) ? query.source : undefined

  const where = and(
    eq(orders.pharmacyId, pharmacyId),
    isNull(orders.deletedAt),
    status   ? eq(orders.status, status) : undefined,
    source   ? eq(orders.source, source) : undefined,
    search   ? contains(orders.customer, search) : undefined,
    dateFrom ? gte(orders.order_date, new Date(dateFrom)) : undefined,
    dateTo   ? lte(orders.order_date, new Date(dateTo + 'T23:59:59')) : undefined,
  )

  const [rows, [{ total }]] = await Promise.all([
    db.query.orders.findMany({
      where, offset: skip, limit: take,
      with: orderWith,
      orderBy: [desc(orders.order_date)],
    }),
    db.select({ total: count() }).from(orders).where(where),
  ])

  return { orders: rows, total, page, pageSize }
}

export async function getOrderById(id, pharmacyId) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, id), eq(orders.pharmacyId, pharmacyId), isNull(orders.deletedAt)),
    with: orderWith,
  })
  return order ?? null
}

export async function updateOrderStatus(id, pharmacyId, userId, status, req) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, id), eq(orders.pharmacyId, pharmacyId), isNull(orders.deletedAt)),
  })
  if (!order) throw { statusCode: 404, message: req.t('order.not_found') }

  const [updated] = await db.update(orders).set({ status }).where(eq(orders.id, id)).returning()

  await createAuditLog({
    action: 'UPDATE_STATUS', entity: 'orders', entity_id: id,
    old_values: { status: order.status }, new_values: { status },
    userId, pharmacyId, req,
  })

  return updated
}

export async function cancelOrder(id, pharmacyId, req) {
  const order = await db.query.orders.findFirst({
    where: and(eq(orders.id, id), eq(orders.pharmacyId, pharmacyId), isNull(orders.deletedAt)),
  })
  if (!order) return null
  // A completed order already has its sale — deleting it would leave the sale orphaned
  if (order.status === 'COMPLETED') throw { statusCode: 409, message: req.t('order.cannot_delete_completed') }
  // An online order still awaiting pickup can only be deleted once its pickup deadline has passed
  const active  = order.status === 'PENDING' || order.status === 'READY'
  const expired = order.pickup_expires_at && new Date(order.pickup_expires_at) < new Date()
  if (order.source === 'ONLINE' && active && !expired)
    throw { statusCode: 409, message: req.t('order.not_expired') }

  const [cancelled] = await db.update(orders)
    .set({ deletedAt: new Date(), status: 'CANCELLED' })
    .where(and(eq(orders.id, id), eq(orders.pharmacyId, pharmacyId)))
    .returning({ id: orders.id })
  return cancelled ?? null
}
