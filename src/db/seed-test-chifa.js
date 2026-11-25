// Seed de test complet pour la Pharmacie Chifa : conditionnements (boîte → plaquette → comprimé…), lots,
// réceptions, ventes au comptoir et au détail, inventaires, commandes en ligne et en magasin.
// Base neuve : `npm run db:migrate` → `npm run db:seed` → `npm run db:seed-test`.
// Ventes, réceptions, inventaires et commandes magasin passent par les services de l'API : stock, lots
// (premier expiré, premier sorti) et mouvements sont exactement ceux que produirait l'application.
// Ne s'exécute qu'une fois : si les produits de test existent déjà, rien n'est refait.
import 'dotenv/config'
import { eq, and, like } from 'drizzle-orm'
import db, { pool } from '../config/database.js'
import {
  pharmacy, users, category, products, productUnits, batches, stockMovements,
  sales, saleDetails, receptions, orders, orderDetails, notifications,
} from './schema.js'
import { normalizeUnits, unitSalePrice } from '../services/productUnit.service.js'
import { createSale } from '../services/sale.service.js'
import { createReception, completeReception } from '../services/reception.service.js'
import { applyInventory } from '../services/inventory.service.js'
import { createOrder } from '../services/order.service.js'
import { checkAndUpdateExpiredBatches } from '../services/batch.service.js'
import { notif } from '../utils/notification.js'

const CHIFA_LICENSE = 'MR-NKC-2024-001'
const daysAgo   = n => new Date(Date.now() - n * 86400000)
const daysAhead = n => new Date(Date.now() + n * 86400000)
const iso       = d => d.toISOString().slice(0, 10)

// Services need a request for translations and the audit log
const req = { t: (key, p) => (p ? `${key} ${JSON.stringify(p)}` : key), ip: '127.0.0.1', headers: {}, get: () => '' }

// ── Produits ─────────────────────────────────────────────────────────────────────────────────
// units : du plus grand au plus petit, base_quantity = unités de base contenues ; main = unité du prix de vente.
// sellable: false = non vendue au détail ; price = prix fixé de l'unité (sinon calculé depuis l'unité principale).
// batches : [quantité dans l'unité principale, jours avant expiration (négatif = déjà expiré), prix d'achat de
// l'unité principale (défaut : buy)] ; le lot garde son coût par unité de base (unit_cost), d'où le bénéfice des ventes.
// stock = total des lots, sauf stockBase (en unités de base, part non suivie par lot : coûtée au prix d'achat du produit).
const CATALOG = [
  { key: 'para', bc: '6299000000001', name: 'Paracétamol 1g comprimés', cat: 'Analgésique', sale: 30, buy: 18, threshold: 3,
    units: [{ unit: 'BOX', base_quantity: 16, main: true }, { unit: 'BLISTER', base_quantity: 8, price: 16 }, { unit: 'TABLET', base_quantity: 1 }],
    batches: [[4, 25, 16], [8, 400]] }, // lot qui expire dans 25 jours, acheté moins cher (16) que le suivant (18)
  { key: 'amox', bc: '6299000000002', name: 'Amoxicilline 500mg gélules', cat: 'Antibiotique', sale: 150, buy: 90, threshold: 4,
    units: [{ unit: 'BOX', base_quantity: 30, main: true }, { unit: 'BLISTER', base_quantity: 10, price: 55 }, { unit: 'CAPSULE', base_quantity: 1, sellable: false }],
    batches: [[6, 300]] },
  { key: 'ibu', bc: '6299000000003', name: 'Ibuprofène 400mg comprimés', cat: 'Anti-inflammatoire', sale: 45, buy: 25, threshold: 3,
    units: [{ unit: 'BOX', base_quantity: 30, main: true }, { unit: 'BLISTER', base_quantity: 10 }, { unit: 'TABLET', base_quantity: 1 }],
    batches: [[1, 60, 22], [8, 500]] }, // le 1er lot (acheté 22) sera épuisé par une vente : coût sur 2 lots
  { key: 'doli', bc: '6299000000004', name: 'Doliprane 500mg', cat: 'Analgésique', sale: 35, buy: 20, threshold: 5,
    units: [{ unit: 'CARTON', base_quantity: 160, sellable: false }, { unit: 'BOX', base_quantity: 16, main: true }, { unit: 'TABLET', base_quantity: 1 }],
    batches: [[6, 365]] },
  { key: 'metf', bc: '6299000000005', name: 'Metformine 850mg comprimés', cat: 'Antidiabétique', sale: 80, buy: 45, threshold: 3,
    units: [{ unit: 'BOX', base_quantity: 30, main: true }, { unit: 'BLISTER', base_quantity: 10 }, { unit: 'TABLET', base_quantity: 1 }],
    stockBase: 35, batches: [] }, // stock faible (1 boîte + 5 comprimés), non suivi par lot
  { key: 'sro', bc: '6299000000006', name: 'SRO sachets réhydratation', cat: 'Pédiatrie', sale: 60, buy: 35, threshold: 2,
    units: [{ unit: 'BOX', base_quantity: 20, main: true }, { unit: 'SACHET', base_quantity: 1, price: 4 }],
    batches: [[5, 240]] },
  { key: 'smecta', bc: '6299000000007', name: 'Smecta 3g sachets', cat: 'Gastro-entérologie', sale: 120, buy: 70, threshold: 2,
    units: [{ unit: 'BOX', base_quantity: 30, main: true }, { unit: 'SACHET', base_quantity: 1 }],
    batches: [[3, 180], [1, -10]] }, // un lot expiré il y a 10 jours
  { key: 'serum', bc: '6299000000008', name: 'Sérum physiologique unidoses', cat: 'Pédiatrie', sale: 90, buy: 50, threshold: 3,
    units: [{ unit: 'BOX', base_quantity: 30, main: true }, { unit: 'AMPOULE', base_quantity: 1 }],
    batches: [[8, 700]] },
  { key: 'vitc', bc: '6299000000009', name: 'Vitamine C 1000mg effervescent', cat: 'Complément alimentaire', sale: 70, buy: 40, threshold: 2,
    units: [{ unit: 'TUBE', base_quantity: 20, main: true }, { unit: 'TABLET', base_quantity: 1, sellable: false }],
    batches: [[6, 450]] },
  { key: 'sirop', bc: '6299000000010', name: 'Sirop toux enfant 100ml', cat: 'Pédiatrie', sale: 85, buy: 50, threshold: 3,
    units: [{ unit: 'BOTTLE', base_quantity: 1, main: true }], batches: [[12, 365]] }, // une seule unité
  { key: 'creme', bc: '6299000000011', name: 'Crème cicatrisante 50g', cat: 'Dermatologie', sale: 110, buy: 60, threshold: 2,
    units: [{ unit: 'TUBE', base_quantity: 1, main: true }], batches: [[7, 600]] },
  { key: 'azi', bc: '6299000000012', name: 'Azithromycine 250mg comprimés', cat: 'Antibiotique', sale: 180, buy: 105, threshold: 2,
    units: [{ unit: 'BOX', base_quantity: 6, main: true }, { unit: 'TABLET', base_quantity: 1, sellable: false }],
    batches: [] }, // rupture de stock
]

async function seedProduct(ph, userId, cats, p) {
  const units = normalizeUnits(p.units.map(u => ({
    unit: u.unit, base_quantity: u.base_quantity, is_main: !!u.main, sellable: u.sellable !== false, sale_price: u.price ?? null,
  })), req)
  const size  = units.find(u => u.is_main).base_quantity
  const stock = p.stockBase ?? p.batches.reduce((s, [q]) => s + q * size, 0)

  return db.transaction(async (tx) => {
    const [created] = await tx.insert(products).values({
      name: p.name, barcode: p.bc, description: 'Produit de test (seed-test-chifa)',
      categoryId: cats[p.cat].id, pharmacyId: ph.id, userId,
      sale_price: p.sale, purchase_price: p.buy, stock, threshold: p.threshold * size,
      status: stock > 0 ? 'AVAILABLE' : 'OUT_OF_STOCK', unit_type: units.find(u => u.is_main).unit,
    }).returning()

    const rows = await tx.insert(productUnits).values(units.map(u => ({ ...u, productId: created.id }))).returning()
    for (const [i, [qty, days, buy = p.buy]] of p.batches.entries()) {
      await tx.insert(batches).values({
        number: `TST-${p.bc.slice(-3)}-${i + 1}`, productId: created.id, pharmacyId: ph.id,
        quantity: qty * size, initial_quantity: qty * size, expiration_date: daysAhead(days),
        unit_cost: buy / size, // coût d'une unité de base, comme le fixe une réception
        manufacturing_date: daysAgo(200), status: 'ACTIVE', // les lots expirés sont marqués à la fin
      })
    }
    if (stock > 0) {
      await tx.insert(stockMovements).values({
        productId: created.id, pharmacyId: ph.id, userId, type: 'ENTRY',
        quantity: stock, previous_stock: 0, new_stock: stock, reason: 'Stock initial (seed test)',
      })
    }
    return { ...created, units: rows }
  })
}

// ── Scénario ─────────────────────────────────────────────────────────────────────────────────

/** Ligne de vente / commande : { productId, quantity, unit, price } au prix de l'application */
function line(P, key, quantity, unit) {
  const p = P[key]
  const u = unit ? p.units.find(x => x.unit === unit) : p.units.find(x => x.is_main)
  return { productId: p.id, quantity, unit: u.unit, price: unitSalePrice(p, u, p.units, 'MRU') }
}

async function seedScenario(ph, staff, P) {
  const { admin, caissier, stock: stockUser } = staff

  // Réception validée : 2 cartons de Doliprane (= 20 boîtes, achat en baisse : 18 la boîte au lieu de 20) et
  // 5 boîtes d'Amoxicilline (achat en hausse : 100 au lieu de 90), dont le prix de vente passe de 150 à 165
  const r1 = await createReception(ph.id, stockUser, {
    supplier: 'CAMEC', invoice_number: 'TST-FA-001', items: [
      { productId: P.doli.id, unit: 'CARTON', quantity: 2, price: 180, batchNumber: 'TST-REC-1', expirationDate: iso(daysAhead(540)) },
      { productId: P.amox.id, quantity: 5, price: 100, new_sale_price: 165, batchNumber: 'TST-REC-2', expirationDate: iso(daysAhead(330)) },
    ],
  }, req)
  await completeReception(r1.id, ph.id, stockUser, 'COMPLETED', req)
  await db.update(receptions).set({ reception_date: daysAgo(6) }).where(eq(receptions.id, r1.id))
  // Prix de vente et d'achat changés par la réception : les commandes ci-dessous sont faites aux prix du jour
  for (const p of Object.values(P)) {
    const [fresh] = await db.select({ sale_price: products.sale_price, purchase_price: products.purchase_price })
      .from(products).where(eq(products.id, p.id))
    Object.assign(p, fresh)
  }

  // Ventes au comptoir sur la semaine : à la boîte, à la plaquette, au comprimé, au sachet, à l'ampoule
  const SALES = [
    { days: 6, pay: 'CASH', customer: 'M. Ould Salem', legacy: true, items: [line(P, 'para', 1), line(P, 'para', 2, 'BLISTER'), line(P, 'sirop', 1)] },
    { days: 5, pay: 'CASH', customer: 'Client comptoir', items: [line(P, 'para', 3, 'TABLET'), line(P, 'amox', 1, 'BLISTER')] },
    { days: 4, pay: 'CARD', customer: 'Mme Mint Ahmed', items: [line(P, 'ibu', 2), line(P, 'sro', 5, 'SACHET')] }, // épuise le 1er lot d'Ibuprofène
    { days: 3, pay: 'CASH', customer: 'Client comptoir', items: [line(P, 'smecta', 4, 'SACHET'), line(P, 'serum', 6, 'AMPOULE'), line(P, 'doli', 1)] },
    { days: 2, pay: 'INSURANCE', customer: 'M. Ba', items: [line(P, 'vitc', 1), line(P, 'creme', 1), line(P, 'amox', 2)] },
    { days: 1, pay: 'TRANSFER', customer: 'Client comptoir', items: [line(P, 'metf', 1, 'BLISTER'), line(P, 'ibu', 1, 'BLISTER')] },
    { days: 0, pay: 'CASH', customer: 'Client comptoir', items: [line(P, 'para', 1, 'BLISTER'), line(P, 'doli', 2, 'TABLET')] },
  ]
  for (const s of SALES) {
    const sale = await createSale(ph.id, caissier, { items: s.items, customer: s.customer, payment_method: s.pay }, req)
    await db.update(sales).set({ sale_date: daysAgo(s.days) }).where(eq(sales.id, sale.id))
    // La plus ancienne simule une vente d'avant l'enregistrement des coûts : bénéfice inconnu, exclu des totaux
    if (s.legacy) await db.update(saleDetails).set({ cost: null }).where(eq(saleDetails.saleId, sale.id))
  }

  // Inventaire : 2 ampoules cassées, 1 tube retrouvé, Doliprane conforme (enregistré sans écart)
  const now = id => db.select({ stock: products.stock }).from(products).where(eq(products.id, id)).then(([r]) => r.stock)
  await applyInventory(ph.id, stockUser, [
    { productId: P.serum.id, stock: (await now(P.serum.id)) - 2, notes: '2 ampoules cassées' },
    { productId: P.creme.id, stock: (await now(P.creme.id)) + 1, notes: 'Tube retrouvé en réserve' },
    { productId: P.doli.id,  stock: await now(P.doli.id),        notes: 'Comptage conforme' },
  ], req)

  // Réception en attente (à valider dans l'app), dont une ligne en sachets ; réception annulée.
  // Paracétamol : achat 20 au lieu de 18, prix de vente 30 → 34 appliqué à la validation.
  // SRO : 2 le sachet = 40 la boîte au lieu de 35, prix de vente inchangé (la marge baisse).
  await createReception(ph.id, stockUser, {
    supplier: 'Pharmagroupe Mauritanie', invoice_number: 'TST-FA-002', items: [
      { productId: P.para.id, quantity: 10, price: 20, new_sale_price: 34, batchNumber: 'TST-REC-3', expirationDate: iso(daysAhead(600)) },
      { productId: P.sro.id, unit: 'SACHET', quantity: 40, price: 2 },
      { productId: P.azi.id, quantity: 6, price: 105, batchNumber: 'TST-REC-4', expirationDate: iso(daysAhead(400)) },
    ],
  }, req)
  const r3 = await createReception(ph.id, stockUser, {
    supplier: 'LABOREX', invoice_number: 'TST-FA-003', items: [{ productId: P.vitc.id, quantity: 5, price: 40 }],
  }, req)
  await completeReception(r3.id, ph.id, stockUser, 'CANCELLED', req)

  // Commandes en ligne : à préparer, prête, code expiré, annulée (codes fixes pour les retrouver)
  const ONLINE = [
    { code: 'PH-TST001', status: 'PENDING', customer: 'Aminata Ba', phone: '+222 22 11 00 01', ago: 0, expires: daysAhead(2),
      items: [line(P, 'para', 1), line(P, 'para', 1, 'BLISTER'), line(P, 'sro', 4, 'SACHET')], note: 'Je passe en fin de journée' },
    { code: 'PH-TST002', status: 'READY', customer: 'Moussa Diallo', phone: '+222 22 11 00 02', ago: 1, expires: daysAhead(1),
      items: [line(P, 'amox', 1), line(P, 'serum', 10, 'AMPOULE')] },
    { code: 'PH-TST003', status: 'PENDING', customer: 'Fatimetou Sall', phone: '+222 22 11 00 03', ago: 4, expires: daysAgo(2),
      items: [line(P, 'smecta', 1)] }, // code de retrait expiré
    { code: 'PH-TST004', status: 'CANCELLED', customer: 'Oumar Kane', phone: '+222 22 11 00 04', ago: 3, expires: daysAgo(1),
      items: [line(P, 'vitc', 2)] },
  ]
  for (const o of ONLINE) {
    const units = o.items.map(i => Object.values(P).find(p => p.id === i.productId).units.find(u => u.unit === i.unit))
    const total = o.items.reduce((s, i) => s + i.quantity * i.price, 0)
    const [created] = await db.insert(orders).values({
      pharmacyId: ph.id, customer: o.customer, customer_phone: o.phone, customer_note: o.note ?? null,
      source: 'ONLINE', status: o.status, total_amount: total, order_date: daysAgo(o.ago),
      pickup_code: o.code, pickup_expires_at: o.expires,
    }).returning({ id: orders.id })
    await db.insert(orderDetails).values(o.items.map((i, k) => ({
      orderId: created.id, productId: i.productId, quantity: i.quantity, base_quantity: i.quantity * units[k].base_quantity,
      unit_type: i.unit, price: i.price, total: i.quantity * i.price,
    })))
    if (o.status !== 'CANCELLED') {
      await db.insert(notifications).values({
        pharmacyId: ph.id, type: 'INFO', ...notif('online_order', { code: o.code, customer: o.customer, amount: total, currency: 'MRU' }),
      })
    }
  }

  // Commande magasin (passée par le comptoir pour un client professionnel), à retirer
  await createOrder(ph.id, admin, {
    customer: 'Clinique Espoir', customer_phone: '+222 45 00 00 10', delivery_date: iso(daysAhead(2)),
    items: [{ productId: P.ibu.id, quantity: 3, price: 45 }, { productId: P.smecta.id, quantity: 1, price: 120 }],
  }, req)

  // Lots dont la date est passée → EXPIRED (comme le fait la tâche planifiée)
  await checkAndUpdateExpiredBatches(ph.id)
}

async function main() {
  const [ph] = await db.select().from(pharmacy).where(eq(pharmacy.license_number, CHIFA_LICENSE)).limit(1)
  if (!ph) throw new Error("Pharmacie Chifa introuvable : lancez d'abord `npm run db:seed`.")

  const [already] = await db.select({ id: products.id }).from(products)
    .where(and(eq(products.pharmacyId, ph.id), like(products.barcode, '6299%'))).limit(1)
  if (already) { console.log('⏭️  Données de test déjà présentes pour la Pharmacie Chifa : rien à faire.'); return }

  const staffRows = await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.pharmacyId, ph.id))
  const byRole = role => staffRows.find(u => u.role === role)?.id ?? staffRows[0]?.id ?? null
  const staff = { admin: byRole('ADMIN'), caissier: byRole('CAISSIER'), stock: byRole('STOCK_MANAGER') }

  const cats = Object.fromEntries((await db.select().from(category)).map(c => [c.name, c]))
  const missing = [...new Set(CATALOG.map(p => p.cat))].filter(c => !cats[c])
  if (missing.length) throw new Error(`Catégories absentes (${missing.join(', ')}) : lancez d'abord \`npm run db:seed\`.`)

  console.log(`🌱 Seed de test → ${ph.name}\n`)
  const P = {}
  for (const p of CATALOG) P[p.key] = await seedProduct(ph, staff.admin, cats, p)
  console.log(`✅ ${CATALOG.length} produits avec conditionnements et lots`)

  await seedScenario(ph, staff, P)
  console.log('✅ Réceptions : 1 validée (cartons ; Amoxicilline vendue 165 au lieu de 150), 1 en attente (Paracétamol 30 → 34 à la validation ; sachets), 1 annulée')
  console.log('✅ 7 ventes sur 7 jours (boîte, plaquette, comprimé, sachet, ampoule) avec leur coût par lot ; la plus ancienne sans coût (bénéfice inconnu)')
  console.log('✅ Inventaire : 1 écart négatif, 1 positif, 1 conforme')
  console.log('✅ Commandes en ligne PH-TST001 (à préparer), PH-TST002 (prête), PH-TST003 (expirée), PH-TST004 (annulée)')
  console.log('✅ 1 commande magasin à retirer (Clinique Espoir)')
  console.log('✅ Lots : 1 qui expire dans 25 j, 1 expiré, 1 épuisé ; Metformine en stock faible, Azithromycine en rupture')
}

main()
  .catch(e => { console.error('❌', e.message ?? e); process.exitCode = 1 })
  .finally(() => pool.end())
