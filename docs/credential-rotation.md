# Rotating database credentials

For Postgres deployments. Two login roles take turns: while one serves the
application, the other gets a new password. Both are valid during the switch, so
a rolling restart needs no downtime. With a single API instance, expect the
usual pause of a restart. No step touches table data.

## Roles and least privilege

Run once, as an administrator. `sci_owner` owns the schema and runs migrations;
the two application roles only read and write rows.

```sql
CREATE ROLE sci_owner NOLOGIN;
CREATE ROLE sci_rw NOLOGIN;
CREATE ROLE sci_app_a LOGIN IN ROLE sci_rw;
CREATE ROLE sci_app_b NOLOGIN IN ROLE sci_rw;

GRANT USAGE ON SCHEMA public TO sci_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sci_rw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sci_rw;
ALTER DEFAULT PRIVILEGES FOR ROLE sci_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sci_rw;
ALTER DEFAULT PRIVILEGES FOR ROLE sci_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO sci_rw;
```

Set the first password with `\password sci_app_a` in `psql`.

- The default privileges apply only to objects `sci_owner` creates. Run
  migrations as `sci_owner` (or a member that does `SET ROLE sci_owner`), or
  repeat the two `GRANT ... ON ALL` statements after each migration.
- An existing database whose tables belong to another role keeps working with
  these grants; move ownership separately if you want migrations to run as
  `sci_owner`.
- A process that applies migrations on start needs the owner's credential, so
  run migrations as their own step before using the application roles.

## Rotate

With `a` live and `b` idle (swap the letters next time):

1. Back up the database.
2. Give the idle role a new password:

   ```bash
   ADMIN_DATABASE_URL=postgresql://admin@db-host:5432/sci_healthcare \
     scripts/rotate-db-password.sh rotate sci_app_b new-credentials.env
   ```

3. Put that user and password into `DATABASE_URL` in your secret store, then
   delete `new-credentials.env`.
4. Restart the API and indexer, one at a time if you run several.
5. Check `/ready` answers 200 and that the indexed ledger advances.
6. Disable the old role:

   ```bash
   ADMIN_DATABASE_URL=... scripts/rotate-db-password.sh retire sci_app_a
   ```

   It refuses while the old role still has connections. Behind a connection
   pooler those sessions may belong to the pooler: update its credentials and
   recycle it first.

## Roll back

Before step 6, restore the previous `DATABASE_URL` and restart. After step 6,
run `rotate` on the retired role to give it a new password and login again.

## Leaked credential

Do steps 2 to 4, then end the old role's sessions and retire it at once:

```sql
ALTER ROLE sci_app_a NOLOGIN;
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'sci_app_a';
```

## Docker Compose stacks

The bundled Compose files build `DATABASE_URL` from `POSTGRES_USER` and
`POSTGRES_PASSWORD`, which initialise the volume only once. Changing them in
`.env` does not change the database, so create the roles above and point the
application's `DATABASE_URL` at them instead.
