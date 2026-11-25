import { eq, and, or, isNull, gte, lte, inArray, desc, count, sum, sql } from 'drizzle-orm'
import db from '../config/database.js'
import { products, pharmacy, sales, saleDetails, stockMovements } from '../db/schema.js'
import { contains } from '../db/helpers.js'
import { getPaginationParams } from '../utils/response.js'
import { createAuditLog } from '../utils/audit.js'
import { generateInvoiceNumber } from '../utils/invoice.js'
import { consumeBatches, movementParts, exitCost, productUnitCost } from './batch.service.js'
import { unitsByProduct, lineUnit, unitSalePrice } from './productUnit.service.js'

export async function createSale(pharmacyId, userId, data, req) {
  const { items, customer, customer_phone, customer_email, payment_method, discount = 0, tax = 0 } = data

  // ── 1. Validate stock for all items ──────────────────────────────────────
  const productIds = [...new Set(items.map(i => i.productId))]
  const found      = await db.query.products.findMany({
    where: and(inArray(products.id, productIds), eq(products.pharmacyId, pharmacyId), isNull(products.deletedAt)),
  })

  const productMap = Object.fromEntries(found.map(p => [p.id, p]))

  // Each line is sold in a unit of the product (`unit`: box, blister, tablet…; main unit by default).
  // Stock is counted in base units (tablets): baseQty = quantity × base units in that unit.
  const unitsMap = await unitsByProduct(db, productIds)
  // Prices are the pharmacy's, never the ones sent by the browser: rounded in its currency
  const [{ currency }] = await db.select({ currency: pharmacy.currency }).from(pharmacy).where(eq(pharmacy.id, pharmacyId))
  const units    = []
  const baseQty  = []
  const prices   = []
  const needed   = {}
  for (const item of items) {
    const product = productMap[item.productId]
    if (!product) throw { statusCode: 404, message: req.t('product.not_found') }
    const unit = lineUnit(unitsMap[product.id], item.unit, product, { sellableOnly: true }, req)
    const base = item.quantity * unit.base_quantity
    // A product with packagings is sold in whole units: half a blister means selling 5 tablets instead
    if (unitsMap[product.id].length > 1 && !Number.isInteger(Number(item.quantity))) {
      throw { statusCode: 422, message: req.t('product.whole_units_only', { name: product.name }) }
    }
    units.push(unit)
    baseQty.push(base)
    prices.push(unitSalePrice(product, unit, unitsMap[product.id].length ? unitsMap[product.id] : [unit], currency))
    needed[product.id] = (needed[product.id] || 0) + base
  }

  // A product can be on several lines (a box + a few blisters): check the total, shown in main units
  for (const [id, base] of Object.entries(needed)) {
    const product = productMap[id]
    if (product.stock < base) {
      const size = lineUnit(unitsMap[id], null, product, {}, req).base_quantity
      throw {
        statusCode: 422,
        message: req.t('product.insufficient_stock', {
          name: product.name,
          available: Number((product.stock / size).toFixed(2)),
          requested: Number((base / size).toFixed(2)),
        }),
      }
    }
  }

  // ── 2. Create sale + details + update stock + movements in transaction ────
  const invoiceNumber = generateInvoiceNumber('VTE')

  const saleId = await db.transaction(async (tx) => {
    // Take each line out of its batches, earliest expiry first
    const allocations = []
    for (const [i, item] of items.entries()) {
      allocations.push(await consumeBatches(tx, {
        pharmacyId, productId: item.productId, quantity: baseQty[i], preferredBatchId: item.batchId,
      }, req))
    }

    // Calculate totals
    let subtotal = 0
    const detailsData = items.map((item, i) => {
      // A line discount is a deliberate gesture, kept; it can't exceed the line amount
      const gross     = item.quantity * prices[i]
      const lineDisc  = Math.min(parseFloat(item.discount || 0), gross)
      const lineTotal = gross - lineDisc
      subtotal += lineTotal
      return {
        productId: item.productId,
        batchId:   allocations[i][0]?.batchId ?? null, // main batch; the per-batch split is in stockMovements
        quantity:  item.quantity,
        base_quantity: baseQty[i],
        price:     prices[i],
        discount:  lineDisc,
        total:     lineTotal,
        // Cost of the batches this line really took (FEFO), frozen: later deliveries never change it
        cost:      exitCost(baseQty[i], allocations[i], productUnitCost(productMap[item.productId], unitsMap[item.productId])),
        unit_type: units[i].unit,
        unit_name: item.unit_name || null,
        unit_quantity: item.unit_quantity || null,
      }
    })

    const totalAmount = subtotal - parseFloat(discount) + parseFloat(tax)

    // Create sale
    const [newSale] = await tx.insert(sales).values({
      pharmacyId,
      userId,
      invoice_number: invoiceNumber,
      customer:       customer || null,
      customer_phone: customer_phone || null,
      customer_email: customer_email || null,
      payment_method: payment_method || 'CASH',
      discount:       parseFloat(discount),
      tax:            parseFloat(tax),
      total_amount:   Math.max(0, totalAmount),
    }).returning({ id: sales.id })

    await tx.insert(saleDetails).values(detailsData.map(d => ({ ...d, saleId: newSale.id })))

    // Update stock + one movement per batch used (plus one for any untracked remainder).
    // Running stock per product, since a product can be on several lines.
    const stockNow = Object.fromEntries(found.map(p => [p.id, p.stock]))
    for (const [i, item] of items.entries()) {
      const previous = stockNow[item.productId]
      const newStock = stockNow[item.productId] = previous - baseQty[i]

      await tx.update(products)
        .set({
          stock: newStock,
          status: newStock <= 0 ? 'OUT_OF_STOCK' : 'AVAILABLE',
        })
        .where(eq(products.id, item.productId))

      await tx.insert(stockMovements).values(movementParts(baseQty[i], allocations[i], previous).map(part => ({
        productId:      item.productId,
        pharmacyId,
        userId,
        batchId:        part.batchId,
        type:           'SALE',
        quantity:       -part.quantity,
        previous_stock: part.previous,
        new_stock:      part.next,
        reference_id:   newSale.id,
        reason:         `Vente ${invoiceNumber}`,
        unit_type:      units[i].unit,
      })))
    }

    return newSale.id
  })

  const sale = await db.query.sales.findFirst({
    where: eq(sales.id, saleId),
    with: {
      details: { with: { product: { columns: { id: true, name: true } } } },
      user:    { columns: { id: true, name: true } },
    },
  })

  await createAuditLog({
    action: 'CREATE', entity: 'sales', entity_id: sale.id,
    new_values: { invoice: invoiceNumber, total: sale.total_amount },
    userId, pharmacyId, req,
  })

  return sale
}

/** Numéro de facture de la vente issue d'une commande — identique au n° du reçu de retrait */
export const orderInvoiceNumber = orderId => `CMD-${String(orderId).padStart(6, '0')}`

/**
 * Enregistre en vente une commande retirée (pour l'historique et le CA).
 * Ne touche pas au stock : validate-pickup s'en charge déjà.
 * `order` doit inclure ses `details`. `costs` : coût d'achat de chaque ligne (même ordre que details),
 * calculé sur les lots sortis au retrait ; absent (reprise d'anciennes commandes) = coût inconnu.
 */
export async function createSaleFromOrder(tx, order, { userId, payment_method = 'CASH', sale_date = new Date(), costs = [] }) {
  const [sale] = await tx.insert(sales).values({
    pharmacyId:     order.pharmacyId,
    userId,
    sale_date,
    invoice_number: orderInvoiceNumber(order.id),
    customer:       order.customer,
    customer_phone: order.customer_phone,
    customer_email: order.customer_email,
    payment_method,
    discount:       0,
    tax:            0,
    total_amount:   order.total_amount,
  }).returning()

  if (order.details.length) {
    await tx.insert(saleDetails).values(order.details.map((d, i) => ({
      cost:      costs[i] ?? null,
      saleId:    sale.id,
      productId: d.productId,
      quantity:  d.quantity,
      base_quantity: d.base_quantity,
      price:     d.price,
      discount:  0,
      total:     d.total ?? d.quantity * d.price,
      unit_type: d.unit_type,
    })))
  }
  return sale
}

export async function getSales(pharmacyId, query) {
  const { page, pageSize, skip, take } = getPaginationParams(query)
  const { search, dateFrom, dateTo, payment_method } = query

  const where = and(
    eq(sales.pharmacyId, pharmacyId),
    isNull(sales.deletedAt),
    search ? or(contains(sales.customer, search), contains(sales.invoice_number, search)) : undefined,
    dateFrom ? gte(sales.sale_date, new Date(dateFrom)) : undefined,
    dateTo   ? lte(sales.sale_date, new Date(dateTo + 'T23:59:59')) : undefined,
    payment_method ? eq(sales.payment_method, payment_method) : undefined,
  )

  const [rows, [{ total }]] = await Promise.all([
    db.query.sales.findMany({
      where,
      offset: skip, limit: take,
      with: {
        user:    { columns: { id: true, name: true } },
        details: {
          with: { product: { columns: { id: true, name: true } } },
        },
      },
      orderBy: [desc(sales.sale_date)],
    }),
    db.select({ total: count() }).from(sales).where(where),
  ])

  return { sales: rows.map(s => ({ ...s, profit: saleProfit(s) })), total, page, pageSize }
}

export async function getSaleById(id, pharmacyId, req) {
  const sale = await db.query.sales.findFirst({
    where: and(eq(sales.id, id), eq(sales.pharmacyId, pharmacyId), isNull(sales.deletedAt)),
    with: {
      user:    { columns: { id: true, name: true } },
      details: {
        with: {
          product: { columns: { id: true, name: true, barcode: true, unit_type: true } },
          batch:   { columns: { id: true, number: true, expiration_date: true } },
        },
      },
    },
  })
  if (!sale) throw { statusCode: 404, message: req.t('sale.not_found') }
  return { ...sale, profit: saleProfit(sale) }
}

/**
 * Profit of a sale: amount cashed excluding tax (line and sale discounts already deducted) minus the purchase
 * cost frozen on its lines (cost of the batches sold). null when a line has no known cost (sales made before
 * costs were recorded): an incomplete cost would show a false profit.
 */
export function saleProfit(sale) {
  const details = sale.details || []
  if (!details.length || details.some(d => d.cost == null)) return null
  const cost = details.reduce((s, d) => s + Number(d.cost), 0)
  return Math.round((Number(sale.total_amount || 0) - Number(sale.tax || 0) - cost) * 100) / 100
}

/**
 * Profit of the sales since a date, same rule as saleProfit, counting only sales whose every line has a cost.
 * `unknown`: sales left out because their cost is unknown, so the screen can say the total is partial.
 */
function profitSince(pharmacyId, since) {
  return db.execute(sql`
    SELECT
      COALESCE(SUM(s.total_amount - COALESCE(s.tax, 0) - c.cost) FILTER (WHERE c.missing = 0), 0)::float AS profit,
      COUNT(*) FILTER (WHERE c.missing > 0)::int AS unknown
    FROM sales s
    JOIN (
      SELECT "saleId", SUM(cost) AS cost, COUNT(*) FILTER (WHERE cost IS NULL) AS missing
      FROM "saleDetails" GROUP BY "saleId"
    ) c ON c."saleId" = s.id
    WHERE s."pharmacyId" = ${pharmacyId} AND s."deletedAt" IS NULL AND s.sale_date >= ${since}
  `).then(res => ({
    profit:  Math.round(Number(res.rows[0]?.profit || 0) * 100) / 100,
    unknown: Number(res.rows[0]?.unknown || 0),
  }))
}

function salesSince(pharmacyId, since) {
  return db
    .select({ sum: sum(sales.total_amount), count: count() })
    .from(sales)
    .where(and(eq(sales.pharmacyId, pharmacyId), isNull(sales.deletedAt), gte(sales.sale_date, since)))
    .then(([row]) => row)
}

export async function getSalesStats(pharmacyId) {
  const today = new Date()
  const startOfDay   = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1)

  const [caToday, caMonth, [{ totalSales }], last7days, profitToday, profitMonth] = await Promise.all([
    salesSince(pharmacyId, startOfDay),
    salesSince(pharmacyId, startOfMonth),
    db.select({ totalSales: count() }).from(sales)
      .where(and(eq(sales.pharmacyId, pharmacyId), isNull(sales.deletedAt))),
    // Last 7 days daily breakdown
    db.execute(sql`
      SELECT
        DATE(sale_date) as date,
        COUNT(*)::int as count,
        COALESCE(SUM(total_amount), 0)::float as total
      FROM sales
      WHERE "pharmacyId" = ${pharmacyId}
        AND "deletedAt" IS NULL
        AND sale_date >= CURRENT_DATE - INTERVAL '6 days'
      GROUP BY DATE(sale_date)
      ORDER BY date ASC
    `).then(res => res.rows.map(r => ({ ...r, date: new Date(r.date) }))),
    profitSince(pharmacyId, startOfDay),
    profitSince(pharmacyId, startOfMonth),
  ])

  return {
    caToday:     parseFloat(caToday.sum  || 0),
    salesCountToday: caToday.count,
    caMonth:     parseFloat(caMonth.sum  || 0),
    salesCountMonth: caMonth.count,
    profitToday:     profitToday.profit,
    profitMonth:     profitMonth.profit,
    profitMonthUnknown: profitMonth.unknown, // ventes du mois sans coût connu, exclues du bénéfice

    totalSales,
    last7days,
  }
}
