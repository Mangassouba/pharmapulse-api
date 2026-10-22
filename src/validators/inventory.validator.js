import { body } from 'express-validator'

export const inventoryValidator = [
  body('items').isArray({ min: 1 }).withMessage('validation.at_least_one_item'),
  body('items.*.productId').isInt({ min: 1 }).withMessage('validation.select'),
  body('items.*.stock').isFloat({ min: 0 }).withMessage('validation.min_zero'),
  body('items.*.notes').optional().trim().isLength({ max: 500 }),
  // Batch the gap concerns (optional): loss taken from it first, surplus added to it
  body('items.*.batchId').optional({ values: 'falsy' }).isInt({ min: 1 }).withMessage('validation.select'),
]

export const singleInventoryValidator = [
  body('productId').isInt({ min: 1 }).withMessage('validation.select'),
  body('stock').isFloat({ min: 0 }).withMessage('validation.min_zero'),
  body('notes').optional().trim().isLength({ max: 500 }),
]
