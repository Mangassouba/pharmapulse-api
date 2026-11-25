/**
 * The profit of sales is management data: only the pharmacy's admin and manager see it.
 * For the other roles (cashier, stock manager) the API never sends it, nor the cost frozen on sale lines.
 */
export const canSeeProfit = user => ['SUPER_ADMIN', 'ADMIN', 'MANAGER'].includes(user?.role)

/** Sale without its profit nor the purchase cost of its lines */
export function hideSaleProfit(sale) {
  if (!sale) return sale
  const { profit, ...rest } = sale
  return rest.details ? { ...rest, details: rest.details.map(({ cost, ...d }) => d) } : rest
}

/** Sales stats without the profit figures */
export function hideStatsProfit(stats) {
  if (!stats) return stats
  const { profitToday, profitMonth, profitMonthUnknown, ...rest } = stats
  return rest
}
