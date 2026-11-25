import { Router } from 'express'
import * as ctrl from '../controllers/order.controller.js'
import { authenticate, authorize } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { orderValidator, updateOrderStatusValidator } from '../validators/order.validator.js'
import { eq, and, isNull } from 'drizzle-orm'
import db from '../config/database.js'
import { orders, products, stockMovements, notifications, users } from '../db/schema.js'
import { createSaleFromOrder } from '../services/sale.service.js'
import { intlLocale } from '../i18n/index.js'
import { notif } from '../utils/notification.js'
import { consumeBatches, movementParts, exitCost, productUnitCost } from '../services/batch.service.js'
import { unitsByProduct } from '../services/productUnit.service.js'

const PAYMENT_METHODS = ['CASH', 'CARD', 'TRANSFER', 'INSURANCE']

const router = Router()
router.use(authenticate)

// ── VERIFY PICKUP CODE — doit être AVANT /:id pour éviter le conflit ──
/**
 * GET /api/orders/verify/:code
 * Pharmacie vérifie un code de retrait client — retourne commande complète
 */
router.get('/verify/:code', async (req, res, next) => {
  try {
    const code       = req.params.code.toUpperCase().trim()
    const pharmacyId = req.user.pharmacyId

    // Sécurité: le code doit appartenir à CETTE pharmacie
    const order = await db.query.orders.findFirst({
      where: and(eq(orders.pickup_code, code), eq(orders.pharmacyId, pharmacyId), isNull(orders.deletedAt)),
      with: {
        details: {
          with: {
            product: {
              columns: { id:true, name:true, barcode:true, unit_type:true }
            }
          }
        }
      }
    })

    if (!order) {
      return res.status(404).json({
        success: false,
        message: req.t('order.code_invalid')
      })
    }

    // Vérifier expiration
    const expired = order.pickup_expires_at && new Date(order.pickup_expires_at) < new Date()
    if (expired && order.status !== 'COMPLETED') {
      return res.status(410).json({
        success: false,
        message: req.t('order.code_expired', { date: new Date(order.pickup_expires_at).toLocaleDateString(intlLocale(req.language)) }),
        data: { pickup_code: order.pickup_code, status: order.status, expired: true }
      })
    }

    // Déjà utilisé
    if (order.pickup_code_used || order.status === 'COMPLETED') {
      return res.status(409).json({
        success: false,
        message: req.t('order.already_picked_up'),
        data: { pickup_code: order.pickup_code, status: order.status, already_used: true }
      })
    }

    // Annulée
    if (order.status === 'CANCELLED') {
      return res.status(409).json({
        success: false,
        message: req.t('order.was_cancelled'),
        data: { pickup_code: order.pickup_code, status: order.status }
      })
    }

    res.json({
      success: true,
      data: {
        id:                order.id,
        pickup_code:       order.pickup_code,
        pickup_expires_at: order.pickup_expires_at,
        status:            order.status,
        source:            order.source,
        total_amount:      order.total_amount,
        customer:          order.customer,
        customer_phone:    order.customer_phone,
        customer_email:    order.customer_email,
        customer_note:     order.customer_note,
        order_date:        order.order_date,
        items:             order.details,
      }
    })
  } catch (err) { next(err) }
})

// ── VALIDATE PICKUP — Valide le retrait + décrémente stock ──────────
/**
 * PATCH /api/orders/:id/validate-pickup
 * Marque la commande COMPLETED et décrémente le stock (en ligne comme en magasin)
 */
router.patch('/:id/validate-pickup', authorize('ADMIN','MANAGER','CAISSIER'), async (req, res, next) => {
  try {
    const orderId    = parseInt(req.params.id)
    const pharmacyId = req.user.pharmacyId
    const userId     = req.user.id
    const { note }   = req.body
    const payment_method = PAYMENT_METHODS.includes(req.body.payment_method) ? req.body.payment_method : 'CASH'

    const order = await db.query.orders.findFirst({
      where: and(eq(orders.id, orderId), eq(orders.pharmacyId, pharmacyId), isNull(orders.deletedAt)),
      with: { details: { with: { product: true } }, pharmacy: { columns: { currency: true } } }
    })

    if (!order)                                     return res.status(404).json({ success:false, message: req.t('order.not_found') })
    if (order.pickup_code_used || order.status === 'COMPLETED') return res.status(409).json({ success:false, message: req.t('order.already_picked_up') })
    if (order.status === 'CANCELLED')               return res.status(409).json({ success:false, message: req.t('order.was_cancelled') })

    // In-store orders have no pickup code: refer to them by id
    const ref = order.pickup_code || `#${order.id}`

    // Vérifier le stock (base_quantity : quantité de la ligne en unités de base, ex. comprimés).
    // Un produit peut être sur plusieurs lignes (une boîte + des plaquettes) : on compare son total.
    const needed = {}
    for (const d of order.details) needed[d.product.id] = (needed[d.product.id] || 0) + d.base_quantity
    const errors = []
    for (const d of order.details) {
      if (needed[d.product.id] === undefined) continue
      if (d.product.stock < needed[d.product.id])
        errors.push(req.t('order.only_in_stock', { name: d.product.name, stock: d.product.stock }))
      delete needed[d.product.id]
    }
    if (errors.length) return res.status(422).json({ success: false, message: errors.join(' ') })

    const { completed: updated, sale } = await db.transaction(async (tx) => {
      // Décrémenter le stock maintenant, en suivant le stock courant de chaque produit d'une ligne à l'autre
      const stockNow = {}
      // Purchase cost of each line, from the batches it takes out (frozen on the sale below)
      const costs    = []
      const unitsMap = await unitsByProduct(tx, order.details.map(d => d.product.id))
      for (const d of order.details) {
        const previous = stockNow[d.product.id] ?? d.product.stock
        const ns = stockNow[d.product.id] = Math.max(0, previous - d.base_quantity)
        await tx.update(products)
          .set({ stock: ns, status: ns <= 0 ? 'OUT_OF_STOCK' : 'AVAILABLE' })
          .where(eq(products.id, d.product.id))
        // Same FEFO batch exit as a counter sale
        const allocations = await consumeBatches(tx, { pharmacyId, productId: d.product.id, quantity: d.base_quantity }, req)
        costs.push(exitCost(d.base_quantity, allocations, productUnitCost(d.product, unitsMap[d.product.id])))
        await tx.insert(stockMovements).values(movementParts(d.base_quantity, allocations, previous).map(part => ({
          productId:     d.product.id,
          pharmacyId,
          userId,
          batchId:       part.batchId,
          type:          'SALE',
          quantity:      -part.quantity,
          previous_stock: part.previous,
          new_stock:     Math.max(0, part.next),
          reference_id:  order.id,
          reason:        order.source === 'ONLINE' ? `Retrait commande en ligne ${ref}` : `Commande magasin ${ref}`
        })))
      }

      // Marquer COMPLETED
      const [completed] = await tx.update(orders)
        .set({
          status:           'COMPLETED',
          pickup_code_used: true,
          validated_by:     userId,
          validated_at:     new Date(),
          validated_note:   note?.trim() || null
        })
        .where(eq(orders.id, orderId))
        .returning()

      // Enregistrer le retrait comme vente (historique des ventes + CA)
      const sale = await createSaleFromOrder(tx, order, { userId, payment_method, sale_date: completed.validated_at, costs })

      // Notification
      await tx.insert(notifications).values({
        pharmacyId,
        ...notif('order_picked_up', { code: ref, customer: order.customer, amount: Number(order.total_amount || 0), currency: order.pharmacy.currency }),
        type:    'SUCCESS'
      })

      return { completed, sale }
    })

    const validator = await db.query.users.findFirst({ where: eq(users.id, userId), columns: { id: true, name: true } })

    res.json({
      success: true,
      message: req.t('order.pickup_validated', { code: ref }),
      data: { ...updated, validator: validator ?? null, sale: { id: sale.id, invoice_number: sale.invoice_number } },
    })
  } catch (err) { next(err) }
})

// ── CRUD standard ────────────────────────────────────────────────────
router.get('/',    ctrl.list)
router.get('/:id', ctrl.getOne)
router.post('/',   orderValidator, validate, ctrl.create)
router.patch('/:id/status', authorize('ADMIN','MANAGER'), updateOrderStatusValidator, validate, ctrl.updateStatus)
router.delete('/:id', authorize('ADMIN','MANAGER'), ctrl.remove)

export default router
