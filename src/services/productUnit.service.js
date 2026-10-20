import { and, eq } from 'drizzle-orm'
import { productUnits } from '../db/schema.js'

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
