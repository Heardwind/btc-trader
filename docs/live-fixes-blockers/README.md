# Fixes for the two execution blockers found in the review of 5ab7ae68

Branch `fix/live-exec-blockers` (from `review/independent-cases` @ 23e67d7, whose parent is the reviewed 5ab7ae68).

- `92c8101` regression cases + neutral simulator seams (account `updateTime`, recvWindow rejection of late signed
  requests, refused connection). They fail on the 5ab7ae68 engine: `blockers-on-5ab7ae68.txt` (40 failed checks).
- the fix commit: they pass: `blockers-on-fix.txt` (0 failed). Compact table: `before-after-summary.txt`.
- Other checks on the fix: `other-checks-on-fix.txt`.

## Reproduce (disposable PostgreSQL only; no Binance endpoint is contacted)

```sh
docker run -d --rm --name btc-blockers-pg -p 127.0.0.1:5437:5432 -e POSTGRES_USER=rev -e POSTGRES_PASSWORD=rev \
  -e POSTGRES_DB=rev --tmpfs /var/lib/postgresql/data postgres:17
for d in blockers_test blockers_upgrade_test suite_test recovery_test upgrade_test; do
  docker exec btc-blockers-pg psql -U rev -c "create database $d"; done
U=postgres://rev:rev@127.0.0.1:5437
cd /home/artem/Desktop/Dev/btc-trader-recovery-review/server

# before: the 5ab7ae68 engine with the seams (commit 92c8101), running the final regression file
B=$(mktemp -d) && git archive 92c8101 | tar -x -C $B
rsync -a ../node_modules/ $B/node_modules/ && rsync -a node_modules/ $B/server/node_modules/
cp review/blockers.cjs review/worker.cjs $B/server/review/
(cd $B/server && pnpm build && DATABASE_URL=$U/blockers_test node review/blockers.cjs)   # exit 1, "40 failed check(s)"

# after (this branch)
pnpm build
docker exec btc-blockers-pg psql -U rev -c "drop database blockers_test" -c "create database blockers_test"
DATABASE_URL=$U/blockers_test node review/blockers.cjs          # exit 0, "0 failed check(s)"
DATABASE_URL=$U/blockers_test node review/blockers.cjs staleAfterFill staleNoUpdateTime staleCurrentUpdateTime   # blocker 1 only
DATABASE_URL=$U/blockers_test node review/blockers.cjs oldWorkerCanDispatch acceptedInvisible provenNeverSent timeoutLost observedNoSend legacyResolvedLateFill  # blocker 2

# existing checks
LIVE_TEST_DATABASE_URL=$U/suite_test pnpm exec vitest run --testTimeout=60000
DATABASE_URL=$U/recovery_test node test/fixtures/live-recovery.cjs
DATABASE_URL=$U/upgrade_test node test/fixtures/live-recovery-upgrade.cjs
(cd .. && pnpm --filter web build)
docker stop btc-blockers-pg
```

The scenario scripts need a `*verify*` database and a candle source (`SOURCE_DATABASE_URL`), see docs/LIVE.md §6.
