/**
 * Crée les sorties de stock manquantes pour les commandes en magasin validées
 * avant que la validation ne décrémente le stock de toutes les commandes.
 * Idempotent : une commande qui a déjà un mouvement « Commande magasin #id » est ignorée
 * (reference_id seul ne suffit pas : il pointe aussi vers des ventes ou des réceptions).
 *
 *   npm run db:backfill-instore-stock            → simulation, n'écrit rien
 *   npm run db:backfill-instore-stock -- --apply → applique les corrections
 */
import 'dotenv/config'
import { eq, and, isNull, inArray, like } from 'drizzle-orm'
import db, { pool } from '../config/database.js'
import { orders, products, stockMovements } from './schema.js'
import { consumeBatches, movementParts } from '../services/batch.service.js'

const APPLY  = process.argv.includes('--apply')
const reason = order => `Commande magasin #${order.id}`

async function main() {
  const completed = await db.query.orders.findMany({
    where: and(eq(orders.source, 'IN_STORE'), eq(orders.status, 'COMPLETED'), isNull(orders.deletedAt)),
    with: { details: true },
  })
  if (!completed.length) return console.log('Aucune commande en magasin validée.')

  const done = new Set(
    (await db.select({ reason: stockMovements.reason }).from(stockMovements)
      .where(and(eq(stockMovements.type, 'SALE'), like(stockMovements.reason, 'Commande magasin #%'))))
      .map(r => r.reason),
  )
  const todo = completed.filter(o => !done.has(reason(o)) && o.details.length)

  console.log(`${completed.length} commande(s) en magasin validée(s), ${todo.length} sans sortie de stock.`)
  if (!todo.length) return
  if (!APPLY) {
    const ids   = [...new Set(todo.flatMap(o => o.details.map(d => d.productId)))]
    const names = new Map((await db.select({ id: products.id, name: products.name }).from(products)
      .where(inArray(products.id, ids))).map(p => [p.id, p.name]))
    for (const o of todo)
      console.log(`  #${o.id} (${o.customer}) : ` + o.details.map(d => `${names.get(d.productId) ?? d.productId} ×${d.quantity}`).join(', '))
    return console.log('\nSimulation uniquement. Relancez avec --apply pour corriger le stock.')
  }

  // Minimal req stand-in: consumeBatches only uses req.t for an error we never trigger (no preferredBatchId)
  const req = { t: key => key }
  let fixed = 0
  for (const order of todo) {
    await db.transaction(async (tx) => {
      for (const d of order.details) {
        // Re-read inside the transaction: several orders may share a product
        const [product] = await tx.select({ id: products.id, stock: products.stock, name: products.name })
          .from(products).where(eq(products.id, d.productId)).for('update')
        if (!product) continue
        if (product.stock < d.quantity)
          console.warn(`  ⚠ #${order.id} « ${product.name} » : stock ${product.stock} < ${d.quantity}, ramené à 0`)

        const ns = Math.max(0, product.stock - d.quantity)
        await tx.update(products)
          .set({ stock: ns, status: ns <= 0 ? 'OUT_OF_STOCK' : 'AVAILABLE' })
          .where(eq(products.id, product.id))
        const allocations = await consumeBatches(tx, { pharmacyId: order.pharmacyId, productId: product.id, quantity: d.quantity }, req)
        await tx.insert(stockMovements).values(movementParts(d.quantity, allocations, product.stock).map(part => ({
          productId:      product.id,
          pharmacyId:     order.pharmacyId,
          userId:         order.validated_by,
          batchId:        part.batchId,
          type:           'SALE',
          quantity:       -part.quantity,
          previous_stock: part.previous,
          new_stock:      Math.max(0, part.next),
          reference_id:   order.id,
          reason:         reason(order),
        })))
      }
    })
    fixed++
  }
  console.log(`${fixed} commande(s) corrigée(s).`)
}

main().catch(e => { console.error(e); process.exit(1) }).finally(() => pool.end())
