import { body } from 'express-validator'
import { UNIT_TYPES } from './product.validator.js'

export const saleValidator = [
  body('items').isArray({ min: 1 }).withMessage('validation.at_least_one_item'),
  body('items.*.productId').isInt({ min: 1 }).withMessage('validation.select'),
  body('items.*.quantity').isFloat({ min: 0.01 }).withMessage('validation.above_zero'),
  // Indicative only: the API prices each line itself (product / unit price)
  body('items.*.price').optional().isFloat({ min: 0 }).withMessage('validation.min_zero'),
  body('items.*.batchId').optional().isInt({ min: 1 }),
  // Unit sold (box, blister, tablet…); must be a sold unit of the product — main unit by default
  body('items.*.unit').optional({ values: 'falsy' }).isIn(UNIT_TYPES).withMessage('validation.invalid_choice'),
  body('items.*.discount').optional().isFloat({ min: 0 }),
  body('customer').optional().trim().isLength({ max: 100 }),
  body('customer_phone').optional().trim().isLength({ max: 30 }),
  body('customer_email').optional().isEmail(),
  body('payment_method').optional().isIn(['CASH','CARD','TRANSFER','INSURANCE']),
  body('discount').optional().isFloat({ min: 0 }),
  body('tax').optional().isFloat({ min: 0 }),
]
