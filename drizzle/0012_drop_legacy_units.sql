DROP TABLE "unitConversions" CASCADE;--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "unit_name";--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "unit_quantity";--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "subunit_type";--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "subunit_name";--> statement-breakpoint
ALTER TABLE "products" DROP COLUMN "is_divisible";