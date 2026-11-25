ALTER TABLE "batches" ADD COLUMN "unit_cost" numeric(14, 6);--> statement-breakpoint
ALTER TABLE "saleDetails" ADD COLUMN "cost" numeric(10, 2);--> statement-breakpoint
-- Lots existants : coût repris de leur dernière réception validée (prix de l'unité reçue / unités de base
-- qu'elle contient). Les lots sans réception (créés à la main) restent sans coût.
-- Les ventes passées gardent un coût inconnu (null) : on ne sait plus quel prix avait leur lot.
UPDATE "batches" b
SET "unit_cost" = x.cost
FROM (
  SELECT DISTINCT ON (rd."batchId") rd."batchId", rd."price" * rd."quantity" / rd."base_quantity" AS cost
  FROM "receptionDetails" rd
  JOIN "receptions" r ON r."id" = rd."receptionId"
  WHERE rd."batchId" IS NOT NULL AND r."status" IN ('COMPLETED', 'PARTIAL')
    AND rd."price" > 0 AND rd."base_quantity" > 0
  ORDER BY rd."batchId", r."reception_date" DESC, rd."id" DESC
) x
WHERE b."id" = x."batchId";
