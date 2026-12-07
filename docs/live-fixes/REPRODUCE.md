# Reproducing the three live-execution regressions

Everything runs locally: a throwaway Postgres container, synthetic data and the in-memory Binance simulator. No
credentials and no network calls to Binance.

```sh
# 1. disposable database (tmpfs, removed on stop)
docker run -d --rm --name btc-livefix-pg -p 127.0.0.1:5436:5432 -e POSTGRES_USER=fix -e POSTGRES_PASSWORD=fix \
  -e POSTGRES_DB=fix --tmpfs /var/lib/postgresql/data postgres:17
docker exec btc-livefix-pg psql -U fix -c "create database livefix_test"
export LIVE_TEST_DATABASE_URL=postgres://fix:fix@127.0.0.1:5436/livefix_test

# 2. on the audited code + tests: 6 of 10 fail
git checkout 10c3605
cd server && pnpm build && pnpm exec vitest run test/live-exec.test.ts --testTimeout=60000 --silent=false; cd ..

# 3. on the fix: 10 of 10 pass
git checkout fix/live-exec-high-severity
cd server && pnpm build && pnpm exec vitest run test/live-exec.test.ts --testTimeout=60000 --silent=false

# single scenarios (-t filters by name)
pnpm exec vitest run test/live-exec.test.ts -t "two workers"            # bug 1 (+ "crashes", "genuine deposits")
pnpm exec vitest run test/live-exec.test.ts -t "lost acknowledgement"   # bug 2 (all three cases)
pnpm exec vitest run test/live-exec.test.ts -t "Pause"                  # bug 3 (race x2, awaiting confirmation, in flight)

docker stop btc-livefix-pg
```

`pnpm build` must run first: the Pause tests start `dist/live/cli.js pause|resume` as a separate OS process. Each
test prints an `[evidence]` line with the orders sent to the simulator, BTC share, recorded flows and booked fills.

## Follow-up recovery regressions

Use separate disposable databases named `recovery_test` and `upgrade_test`. These fixtures create synthetic
accounts, run the scheduler against a local simulator over IPC, and terminate only their own PostgreSQL sessions.
The upgrade fixture starts with an empty database and seeds the schema and representative records through migration 009.

```sh
cd server
pnpm build
LIVE_TEST_DATABASE_URL="$DISPOSABLE_SUITE_URL" pnpm exec vitest run --testTimeout=60000 --silent=false
DATABASE_URL="$DISPOSABLE_RECOVERY_URL" node test/fixtures/live-recovery.cjs
DATABASE_URL="$DISPOSABLE_UPGRADE_URL" node test/fixtures/live-recovery-upgrade.cjs
cd ..
pnpm --filter web build
```

The recovery fixture emits JSON snapshots with scheduler status, exchange submissions, lookups, order states,
fills, fees, ledger entries and contributions. Run the project in an offline sandbox so only the disposable
PostgreSQL endpoint is reachable.
