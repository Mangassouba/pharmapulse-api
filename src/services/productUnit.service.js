import { and, eq, inArray, gt } from 'drizzle-orm'
import { COUNTRIES } from '../config/countries.js'
import {
  productUnits, products, batches, orders, orderDetails, receptions, receptionDetails, stockMovements,
} from '../db/schema.js'

/** To embed in a product read by a list (batches, movements, public pages…): enough for the front
 *  to show "2 Box + 7 Tablet" and the price of each unit sold */
export const unitsForDisplay = { units: { columns: { unit: true, base_quantity: true, is_main: true, sellable: true, sale_price: true } } }

/** Unit of a product without packagings: both base and main unit (1 box = 1 base unit) */
export const singleUnit = (productId, unit) => ({
  productId, unit, base_quantity: 1, is_base: true, is_main: true, sellable: true, position: 0,
})

/** Keeps the main unit in line with products.unit_type when the product form changes it */
export async function syncMainUnit(tx, productId, unit) {
  if (!unit) return
  await tx.update(productUnits).set({ unit })
    .where(and(eq(productUnits.productId, productId), eq(productUnits.is_main, true)))
}

/**
 * Checks the packagings sent by the product form ({ unit, base_quantity, is_main, sellable, sale_price })
 * and returns them ready to store, largest first. Rules: one main unit, no unit twice, the smallest
 * is the base unit (= 1), each level holds a whole number of the next one (box 20 → blister 10 → tablet 1).
 * The main unit is always sellable and its price is products.sale_price.
 */
export function normalizeUnits(input, req) {
  const fail = key => { throw { statusCode: 422, message: req.t(`product.${key}`) } }
  const units = input
    .map(u => ({
      unit:          u.unit,
      base_quantity: Number(u.base_quantity),
      is_main:       u.is_main === true,
      sellable:      u.is_main === true || u.sellable !== false,
      sale_price:    u.is_main === true || u.sale_price == null || u.sale_price === '' ? null : Number(u.sale_price),
    }))
    .sort((a, b) => b.base_quantity - a.base_quantity)

  if (units.filter(u => u.is_main).length !== 1) fail('units_one_main')
  if (new Set(units.map(u => u.unit)).size !== units.length) fail('units_duplicate')
  if (units.at(-1).base_quantity !== 1) fail('units_base')
  for (let i = 0; i < units.length - 1; i++) {
    const [big, small] = [units[i].base_quantity, units[i + 1].base_quantity]
    if (big === small || big % small !== 0) fail('units_chain')
  }
  return units.map((u, i) => ({ ...u, is_base: i === units.length - 1, position: i }))
}

/** Packagings of each product ({ [productId]: [{ unit, base_quantity, is_main, sellable, sale_price }] }) */
export async function unitsByProduct(tx, productIds) {
  const ids = [...new Set(productIds.map(Number))]
  if (!ids.length) return {}
  const rows = await tx.select().from(productUnits).where(inArray(productUnits.productId, ids))
  return Object.fromEntries(ids.map(id => [id, rows.filter(r => r.productId === id)]))
}

/**
 * Unit of a sale or reception line: the one asked (`unit`, e.g. 'BLISTER'), else the main unit.
 * sellableOnly: a sale may only use the units marked as sold. Throws a 422 when the product lacks it.
 * A product never configured has no rows: its main unit is products.unit_type, worth 1 base unit.
 */
export function lineUnit(units, unit, product, { sellableOnly = false } = {}, req) {
  const all   = units?.length ? units : [{ unit: product.unit_type, base_quantity: 1, is_main: true, sellable: true }]
  const found = unit ? all.find(u => u.unit === unit) : all.find(u => u.is_main)
  if (!found || (sellableOnly && !found.sellable)) {
    throw { statusCode: 422, message: req.t('product.unit_not_available', { name: product.name }) }
  }
  return found
}

const DECIMALS = Object.fromEntries(Object.values(COUNTRIES).map(c => [c.currency, c.decimals]))

/**
 * Price of one unit: products.sale_price for the main unit, the unit's own price if set, else pro rata of the
 * main unit rounded to the currency (box 25, 2 blisters → 12.5). Same rule as unitPrice() on the front.
 */
export function unitSalePrice(product, unit, units, currency) {
  if (unit.is_main) return Number(product.sale_price)
  if (unit.sale_price != null) return Number(unit.sale_price)
  const main = units.find(u => u.is_main)
  const f    = 10 ** (DECIMALS[currency] ?? 2)
  return Math.round(Number(product.sale_price) * unit.base_quantity / main.base_quantity * f) / f
}

/** Base units in one main unit of each product ({ [productId]: 20 }); 1 when not configured */
export async function mainUnitSizes(tx, productIds) {
  const ids = [...new Set(productIds.map(Number))]
  if (!ids.length) return {}
  const rows = await tx.select({ productId: productUnits.productId, size: productUnits.base_quantity })
    .from(productUnits)
    .where(and(inArray(productUnits.productId, ids), eq(productUnits.is_main, true)))
  return Object.fromEntries(ids.map(id => [id, rows.find(r => r.productId === id)?.size ?? 1]))
}

/**
 * Replaces the packagings of a product (inside the product update transaction).
 * When the base unit changes, everything counted in base units is converted: product stock and threshold,
 * batches, lines of pending orders and receptions. Adding tablets under a box multiplies by 20; removing
 * them divides by 20, refused if the stock is not a whole number of the new base unit.
 * keepThreshold: the form sent a threshold already expressed in the new base unit.
 */
export async function saveUnits(tx, product, units, { userId, keepThreshold }, req) {
  const old     = await tx.select().from(productUnits).where(eq(productUnits.productId, product.id))
  const oldBase = old.find(u => u.is_base)
  const newBase = units.find(u => u.is_base)

  let factor = 1
  if (oldBase && oldBase.unit !== newBase.unit) {
    const oldBaseNow = units.find(u => u.unit === oldBase.unit) // the old base unit stays, finer units added
    const newBaseOld = old.find(u => u.unit === newBase.unit)   // the new base unit already existed
    if (oldBaseNow)      factor = oldBaseNow.base_quantity
    else if (newBaseOld) factor = 1 / newBaseOld.base_quantity
    else if (await hasStock(tx, product.id)) throw { statusCode: 422, message: req.t('product.units_no_common') }
  }
  if (factor !== 1) await rescaleStock(tx, product, factor, { userId, keepThreshold }, req)

  await tx.delete(productUnits).where(eq(productUnits.productId, product.id))
  await tx.insert(productUnits).values(units.map(u => ({ ...u, productId: product.id })))
}

/** Lines not yet out of / into stock, whose base_quantity follows a base unit change */
async function pendingLines(tx, productId) {
  const orderLines = await tx.select({ id: orderDetails.id, base_quantity: orderDetails.base_quantity })
    .from(orderDetails).innerJoin(orders, eq(orders.id, orderDetails.orderId))
    .where(and(eq(orderDetails.productId, productId), inArray(orders.status, ['PENDING', 'READY'])))
  const receptionLines = await tx.select({ id: receptionDetails.id, base_quantity: receptionDetails.base_quantity })
    .from(receptionDetails).innerJoin(receptions, eq(receptions.id, receptionDetails.receptionId))
    .where(and(eq(receptionDetails.productId, productId), eq(receptions.status, 'PENDING')))
  return { orderLines, receptionLines }
}

async function hasStock(tx, productId) {
  const [p] = await tx.select({ stock: products.stock }).from(products).where(eq(products.id, productId))
  const [batch] = await tx.select({ id: batches.id }).from(batches)
    .where(and(eq(batches.productId, productId), gt(batches.quantity, 0))).limit(1)
  const { orderLines, receptionLines } = await pendingLines(tx, productId)
  return p.stock !== 0 || !!batch || orderLines.length > 0 || receptionLines.length > 0
}

async function rescaleStock(tx, product, factor, { userId, keepThreshold }, req) {
  const scale = v => Math.round(v * factor)
  const whole = v => Math.abs(v * factor - Math.round(v * factor)) < 1e-9

  const productBatches = await tx.select().from(batches).where(eq(batches.productId, product.id))
  const { orderLines, receptionLines } = await pendingLines(tx, product.id)
  const quantities = [
    product.stock,
    ...productBatches.flatMap(b => [b.quantity, b.initial_quantity]),
    ...orderLines.map(l => l.base_quantity),
    ...receptionLines.map(l => l.base_quantity),
  ]
  if (!quantities.every(whole)) throw { statusCode: 422, message: req.t('product.units_stock_not_whole') }

  const newStock = scale(product.stock)
  await tx.update(products)
    .set({ stock: newStock, ...(!keepThreshold && { threshold: scale(product.threshold) }) })
    .where(eq(products.id, product.id))
  for (const b of productBatches) {
    await tx.update(batches).set({ quantity: scale(b.quantity), initial_quantity: scale(b.initial_quantity) })
      .where(eq(batches.id, b.id))
  }
  for (const l of orderLines) {
    await tx.update(orderDetails).set({ base_quantity: scale(l.base_quantity) }).where(eq(orderDetails.id, l.id))
  }
  for (const l of receptionLines) {
    await tx.update(receptionDetails).set({ base_quantity: scale(l.base_quantity) }).where(eq(receptionDetails.id, l.id))
  }

  if (newStock !== product.stock) {
    await tx.insert(stockMovements).values({
      productId:      product.id,
      pharmacyId:     product.pharmacyId,
      userId,
      type:           'ADJUSTMENT',
      quantity:       newStock - product.stock,
      previous_stock: product.stock,
      new_stock:      newStock,
      reason:         factor > 1 ? `Changement d'unité de base (×${factor})` : `Changement d'unité de base (÷${Math.round(1 / factor)})`,
    })
  }
}
