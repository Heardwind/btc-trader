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
