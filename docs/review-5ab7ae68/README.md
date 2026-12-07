# Independent review of fix/live-exec-recovery @ 5ab7ae6860fe072b0c1950d87d4bb81863ddf1d0

Disposable PostgreSQL 17 (tmpfs container), separate worker OS processes running `LiveService.tick()`,
operator actions through `dist/live/cli.js`, SimExchange in the harness process. No Binance contact.

```sh
docker run -d --rm --name btc-review-pg -p 127.0.0.1:5437:5432 -e POSTGRES_USER=rev -e POSTGRES_PASSWORD=rev \
  -e POSTGRES_DB=rev --tmpfs /var/lib/postgresql/data postgres:17
docker exec btc-review-pg psql -U rev -c "create database review_test" -c "create database upgrade2_test"
cd server && pnpm build
DATABASE_URL=postgres://rev:rev@127.0.0.1:5437/review_test node review/harness.cjs hidden lost fence grant resolve resolveStale disable
DATABASE_URL=postgres://rev:rev@127.0.0.1:5437/upgrade2_test node review/upgrade.cjs
node review/summarize.cjs <log>   # one JSON line + timeline per scenario
```
Logs: `supplied-*.log` (Astra's tests), `independent-*.log` / `*.summary.txt` (this review).
