import * as dashboardService from '../services/dashboard.service.js'
import { successResponse } from '../utils/response.js'
import { canSeeProfit, hideStatsProfit } from '../utils/profit.js'

export async function getDashboard(req, res, next) {
  try {
    const data = await dashboardService.getDashboardData(req.user.pharmacyId)
    if (!canSeeProfit(req.user)) data.sales = hideStatsProfit(data.sales)
    return successResponse(res, { message: req.t('dashboard.success'), data })
  } catch (err) { next(err) }
}
