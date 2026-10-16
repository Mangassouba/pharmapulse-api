-- country: free text ("Mauritanie"…) → ISO 3166-1 code; empty or unrecognised → MR
UPDATE "pharmacy" SET "country" = CASE lower(trim(coalesce("country", '')))
  WHEN 'mr' THEN 'MR' WHEN 'mauritanie' THEN 'MR' WHEN 'mauritania' THEN 'MR' WHEN 'موريتانيا' THEN 'MR'
  WHEN 'sn' THEN 'SN' WHEN 'sénégal' THEN 'SN' WHEN 'senegal' THEN 'SN' WHEN 'السنغال' THEN 'SN'
  WHEN 'ml' THEN 'ML' WHEN 'mali' THEN 'ML' WHEN 'مالي' THEN 'ML'
  WHEN 'ci' THEN 'CI' WHEN 'côte d''ivoire' THEN 'CI' WHEN 'cote d''ivoire' THEN 'CI' WHEN 'ivory coast' THEN 'CI'
  WHEN 'bf' THEN 'BF' WHEN 'burkina faso' THEN 'BF'
  WHEN 'ne' THEN 'NE' WHEN 'niger' THEN 'NE' WHEN 'النيجر' THEN 'NE'
  WHEN 'gn' THEN 'GN' WHEN 'guinée' THEN 'GN' WHEN 'guinee' THEN 'GN' WHEN 'guinea' THEN 'GN' WHEN 'غينيا' THEN 'GN'
  WHEN 'ma' THEN 'MA' WHEN 'maroc' THEN 'MA' WHEN 'morocco' THEN 'MA' WHEN 'المغرب' THEN 'MA'
  WHEN 'dz' THEN 'DZ' WHEN 'algérie' THEN 'DZ' WHEN 'algerie' THEN 'DZ' WHEN 'algeria' THEN 'DZ' WHEN 'الجزائر' THEN 'DZ'
  WHEN 'tn' THEN 'TN' WHEN 'tunisie' THEN 'TN' WHEN 'tunisia' THEN 'TN' WHEN 'تونس' THEN 'TN'
  ELSE 'MR' END;--> statement-breakpoint
ALTER TABLE "pharmacy" ALTER COLUMN "country" SET DEFAULT 'MR';--> statement-breakpoint
ALTER TABLE "pharmacy" ALTER COLUMN "country" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "pharmacy" ADD COLUMN "currency" text DEFAULT 'MRU' NOT NULL;--> statement-breakpoint
-- currency derived from country (same table as src/config/countries.js)
UPDATE "pharmacy" SET "currency" = CASE "country"
  WHEN 'SN' THEN 'XOF' WHEN 'ML' THEN 'XOF' WHEN 'CI' THEN 'XOF' WHEN 'BF' THEN 'XOF' WHEN 'NE' THEN 'XOF'
  WHEN 'GN' THEN 'GNF' WHEN 'MA' THEN 'MAD' WHEN 'DZ' THEN 'DZD' WHEN 'TN' THEN 'TND'
  ELSE 'MRU' END;
