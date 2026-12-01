-- Apply after reviewed migrations as shweta_prod_migrator.
-- Reconcile production data before running this.
-- API SQL requires inventory/orders SELECT+INSERT+UPDATE and order_items/
-- payment_events SELECT+INSERT. The API does not query schema_migrations.
-- The initial schema has no SERIAL/IDENTITY columns or sequences.
-- schema_migrations: no runtime privileges; only the migrator reads/writes it.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, shweta_prod_app;
GRANT USAGE ON SCHEMA public TO shweta_prod_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory, public.orders TO shweta_prod_app;
GRANT SELECT, INSERT ON TABLE public.order_items, public.payment_events TO shweta_prod_app;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, shweta_prod_app;
-- No blanket future DML/sequence grants; add reviewed object-specific grants.
ALTER DEFAULT PRIVILEGES FOR ROLE shweta_prod_migrator
  REVOKE ALL PRIVILEGES ON TABLES FROM PUBLIC, shweta_prod_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shweta_prod_migrator IN SCHEMA public
  REVOKE ALL PRIVILEGES ON TABLES FROM PUBLIC, shweta_prod_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shweta_prod_migrator
  REVOKE ALL PRIVILEGES ON SEQUENCES FROM PUBLIC, shweta_prod_app;
ALTER DEFAULT PRIVILEGES FOR ROLE shweta_prod_migrator IN SCHEMA public
  REVOKE ALL PRIVILEGES ON SEQUENCES FROM PUBLIC, shweta_prod_app;