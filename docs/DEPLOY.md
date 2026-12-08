# Deploy on one Oracle Cloud Always Free VM

One Ubuntu 24.04 ARM64 VM runs everything, so the bot keeps running while your laptop is off:

| Part | How it runs | Reachable from |
|---|---|---|
| PostgreSQL 17 | apt package from PGDG, systemd `postgresql@17-main`, data in `/var/lib/postgresql/17/main` (boot volume, survives reboots) | `127.0.0.1:5432` on the VM only |
| Backend + dashboard | systemd `btc-trader` (one process, `Restart=always`, enabled at boot) | `127.0.0.1:3000` on the VM only; you use an SSH tunnel |
| Secrets | `~/btc-trader/.env`, mode 600 (database password, and later the Binance keys you enter in the dashboard) | never leaves the VM |

No domain, no open port except SSH. `LIVE_PRODUCTION_ENABLED` stays `false` until you change it yourself (§6).

Files in `deploy/`:

- `setup.sh`: installs and builds everything and installs the service. You can run it again (updates): it never replaces `.env`, never changes the database password and never drops the database.
- `laptop-dump.sh`: on the laptop. It refuses while the laptop backend runs, while an account is active or while an order is unresolved. Then it writes a `pg_dump`, a fingerprint of the contents and a checksum.
- `restore.sh`: on the VM. It restores the dump, compares the restored contents with the laptop fingerprint and leaves the service stopped.
- `verify.sh`: on the VM, read-only. It checks the service, ports, switches, accounts, balances, orders and H2 price history. It never prints key values.
- `btc-trader.service`: the systemd unit template.
- `summary.sql`: the fingerprint query.

## 1. Oracle console (you do this)

1. **Sign up** at cloud.oracle.com. The **home region** is permanent: pick one outside Binance's restricted locations (not the US; e.g. Frankfurt, Amsterdam, Zurich, Milan). Binance answers HTTP 451 from restricted locations.
2. **Create the VM**: Compute → Instances → *Create instance*.
   - Image: **Canonical Ubuntu 24.04** (the aarch64 build is chosen automatically for Ampere).
   - Shape: *Change shape* → Ampere → **VM.Standard.A1.Flex**, **1 OCPU, 6 GB memory**. That's enough, and it stays inside the Always Free A1 allowance even after Oracle's reported reduction to 2 OCPU / 12 GB.
   - Networking: create a new VCN with a **public subnet** and tick **Assign a public IPv4 address**.
   - SSH keys: *Upload public key*, and give it your laptop's `~/.ssh/id_ed25519.pub` (create one with `ssh-keygen -t ed25519` if you have none).
   - Boot volume: keep the default size (it is within the free block-storage allowance).
   - "Out of capacity" is common for A1: retry later or pick another availability domain.
3. **Firewall**: leave the subnet's default security list as it is (ingress TCP 22 only). **Do not** open 3000 or 5432. Optional: restrict port 22 to your home IP.
4. **Public IP**: note it from the instance page. If you want it to survive deleting and re-creating the VM, make it a *reserved* public IP (Networking → IP management) and check that it stays within your free allowance.
5. **Account type**: Oracle states that idle Always Free instances can be reclaimed on free-tier accounts. A trading bot uses very little CPU. Read Oracle's current Always Free terms. Upgrading the account to Pay As You Go reportedly avoids reclamation while Always Free resources stay free. If you do, set a budget alert (Billing → Budgets) at a small amount.
6. **Binance**: once the VM has its IP, add that IP to your API key's IP restriction (Binance → API Management). A key restricted to your laptop's IP will be rejected from the VM.

## 2. Install on the VM

From your laptop:

```bash
ssh ubuntu@<VM_IP>
```

On the VM, get the code. If the GitHub repository is private, use a read-only deploy key:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/github_deploy
cat ~/.ssh/github_deploy.pub        # GitHub → repository → Settings → Deploy keys → Add (read-only)
GIT_SSH_COMMAND='ssh -i ~/.ssh/github_deploy' git clone git@github.com:Heardwind/btc-trader.git ~/btc-trader
cd ~/btc-trader && git config core.sshCommand 'ssh -i ~/.ssh/github_deploy'
./deploy/setup.sh                   # 5–15 min the first time on ARM
./deploy/verify.sh
```

On a fresh database `verify.sh` reports the H2 price history as incomplete: the backend only backfills 45 days. That is expected if you restore your laptop database (§3); otherwise run `cd ~/btc-trader && pnpm history` once.

## 3. Move the laptop database

The laptop and the VM must **never** run the bot against two databases at the same time. Separate databases do not coordinate: the simulator test `restart-migration.test.ts` 3d shows both buying on one deposit, then both selling.

**On the laptop:**

1. In the dashboard, if any account shows *Trading*, click **Stop trading** and wait until it says **Paused** (not "Pause pending"). Check that no "Waiting for …" order line is shown.
2. Stop the laptop backend (Ctrl+C in its terminal). Keep the database container running (`pnpm db:up`).
3. Dump:
   ```bash
   cd ~/Desktop/Dev/btc-trader
   ./deploy/laptop-dump.sh --retire
   ```
   It refuses (and dumps nothing) if the backend still runs, an account is active, or an order is unresolved. `--retire` sets every account in the **laptop** database to `disabled` after the dump, so the laptop copy can never trade again. The dump keeps the accounts as they were.
4. Copy the three files it names:
   ```bash
   scp deploy/dumps/btc-trader-<stamp>.dump* ubuntu@<VM_IP>:~/
   ```

**On the VM:**

```bash
cd ~/btc-trader
./deploy/restore.sh ~/btc-trader-<stamp>.dump
```

It checks the checksum, stops the service, replaces the database, and compares the restored contents with the laptop fingerprint. That covers the rows in every table, the accounts and their states, the ledger, checksums over every order, fill and cash flow, the candle ranges per feed, and the migrations. It must print `fingerprint: IDENTICAL`. It refuses to overwrite a VM database that already holds live accounts or orders unless you add `--replace`. Then:

```bash
sudo systemctl start btc-trader
./deploy/verify.sh
```

Check in the output:

- **Account state**: your account is listed with state `paused` (or `disabled`), and the line "no account is ACTIVE" passes.
- **Balances**: the ledger lines match the laptop dashboard, and "Spot holdings" shows the last balances read. They refresh once the Binance key works on the VM (§4).
- **Order history**: the order, fill and cash-flow counts and the last 5 orders match the laptop, and "no unresolved order" passes.
- **H2 price history**: shows `complete: 2424/2424 bars, latest daily close stored`. Right after start it may need a minute to fetch the bars since the dump.

**Back on the laptop**: delete the `BINANCE_PRODUCTION_*` lines from the laptop's `.env`. Better still, delete that API key on Binance and create a new one restricted to the VM's IP. Then the laptop cannot trade even if it is started by mistake.

## 4. Dashboard through the SSH tunnel

```bash
ssh -N -L 3000:127.0.0.1:3000 ubuntu@<VM_IP>
```

Leave it running and open **http://127.0.0.1:3000** on the laptop. If the laptop backend is still using port 3000, take another local port (`-L 3001:127.0.0.1:3000`, then open http://127.0.0.1:3001). Saving keys, Start and Stop work through the tunnel because the VM sees the connection coming from its own loopback address. A reverse proxy or an opened port would be refused, and both would be unsafe.

Enter the Binance keys on the Live tab (**Connect**). They are written into `~/btc-trader/.env` on the VM (mode 600). Test and Save do read-only calls only. The account stays **Paused**.

## 5. Day to day

| Task | Command (on the VM) |
|---|---|
| Health check | `~/btc-trader/deploy/verify.sh` |
| Logs | `journalctl -u btc-trader -f` |
| Pause without the dashboard | `cd ~/btc-trader/server && node --env-file=../.env dist/live/cli.js pause --name <account> --reason "..."` |
| Restart the backend | `sudo systemctl restart btc-trader` |
| Update to a new version | **Stop trading → wait for Paused**, then `cd ~/btc-trader && git pull && ./deploy/setup.sh && ./deploy/verify.sh`, then Start again |
| Backup | `pg_dump -Fc "$(grep ^DATABASE_URL ~/btc-trader/.env \| cut -d= -f2-)" > ~/backup-$(date +%F).dump` |

- **Crashes and reboots**: systemd restarts the backend after a crash (5 s) and at boot. An account that was **Active** resumes trading by itself. A **Paused** one stays paused (see the restart findings in `server/test/restart-migration.test.ts`).
- **Updates while paused**: stop trading before updates. If the process stops between deciding to send an order and sending it, the order stays "may still be sent" and blocks the account until you resolve it by hand (test 2d).
- **One backend only**: never run `pnpm dev` or `pnpm start` on the VM next to the service.

## 6. When you decide to trade (not part of this setup)

1. `verify.sh` passes, the laptop is stopped and has no production keys, and the dashboard shows **Production · Connected · Paused** with current holdings and a known H2 signal.
2. Edit `~/btc-trader/.env`: `LIVE_PRODUCTION_ENABLED=true`, then `sudo systemctl restart btc-trader`. The account is still Paused; nothing trades yet.
3. Click **Start trading**, read the confirmation, type the phrase, and confirm.
