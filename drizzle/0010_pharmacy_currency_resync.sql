-- Pharmacies created with a country but left on the default currency ('MRU'):
-- realign currency with country (same table as src/config/countries.js)
UPDATE "pharmacy" SET "currency" = CASE "country"
  WHEN 'SN' THEN 'XOF' WHEN 'ML' THEN 'XOF' WHEN 'CI' THEN 'XOF' WHEN 'BF' THEN 'XOF' WHEN 'NE' THEN 'XOF'
  WHEN 'GN' THEN 'GNF' WHEN 'MA' THEN 'MAD' WHEN 'DZ' THEN 'DZD' WHEN 'TN' THEN 'TND'
  ELSE 'MRU' END;
