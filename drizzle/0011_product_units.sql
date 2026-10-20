ALTER TYPE "public"."UnitType" ADD VALUE 'CARTON' BEFORE 'BOTTLE';--> statement-breakpoint
ALTER TYPE "public"."UnitType" ADD VALUE 'BLISTER' BEFORE 'BOTTLE';--> statement-breakpoint
ALTER TYPE "public"."UnitType" ADD VALUE 'SACHET' BEFORE 'TUBE';--> statement-breakpoint
CREATE TABLE "productUnits" (
	"id" serial PRIMARY KEY NOT NULL,
	"unit" "UnitType" NOT NULL,
	"base_quantity" integer NOT NULL,
	"is_base" boolean DEFAULT false NOT NULL,
	"is_main" boolean DEFAULT false NOT NULL,
	"sellable" boolean DEFAULT true NOT NULL,
	"sale_price" numeric(10, 2),
	"position" integer DEFAULT 0 NOT NULL,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL,
	"updatedAt" timestamp (3) NOT NULL,
	"productId" integer NOT NULL,
	CONSTRAINT "productUnits_base_quantity_check" CHECK ("base_quantity" > 0 AND (NOT "is_base" OR "base_quantity" = 1))
);
--> statement-breakpoint
-- Lignes existantes : toutes les unités valent 1 unité de base, base_quantity = quantity
ALTER TABLE "orderDetails" ADD COLUMN "base_quantity" double precision;--> statement-breakpoint
UPDATE "orderDetails" SET "base_quantity" = "quantity";--> statement-breakpoint
ALTER TABLE "orderDetails" ALTER COLUMN "base_quantity" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "receptionDetails" ADD COLUMN "base_quantity" double precision;--> statement-breakpoint
UPDATE "receptionDetails" SET "base_quantity" = "quantity";--> statement-breakpoint
ALTER TABLE "receptionDetails" ALTER COLUMN "base_quantity" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "saleDetails" ADD COLUMN "base_quantity" double precision;--> statement-breakpoint
UPDATE "saleDetails" SET "base_quantity" = "quantity";--> statement-breakpoint
ALTER TABLE "saleDetails" ALTER COLUMN "base_quantity" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "productUnits" ADD CONSTRAINT "productUnits_productId_fkey" FOREIGN KEY ("productId") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "productUnits_productId_unit_key" ON "productUnits" USING btree ("productId","unit");--> statement-breakpoint
CREATE UNIQUE INDEX "productUnits_productId_base_key" ON "productUnits" USING btree ("productId") WHERE "is_base";--> statement-breakpoint
CREATE UNIQUE INDEX "productUnits_productId_main_key" ON "productUnits" USING btree ("productId") WHERE "is_main";--> statement-breakpoint
-- Chaque produit existant a une seule unité, à la fois de base et principale : son stock ne change pas
INSERT INTO "productUnits" ("productId", "unit", "base_quantity", "is_base", "is_main", "sellable", "position", "updatedAt")
SELECT "id", "unit_type", 1, true, true, true, 0, now() FROM "products";
