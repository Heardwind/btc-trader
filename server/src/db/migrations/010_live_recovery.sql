-- A committed grant survives session loss. Pause is pending while an old worker may still dispatch.
ALTER TABLE live_orders ADD COLUMN dispatch_pending boolean NOT NULL DEFAULT false;

-- Workers from the previous version must be stopped before upgrading.
UPDATE live_orders
SET status = 'REVIEW_REQUIRED',
    last_error = CASE WHEN status = 'NOT_ACCEPTED'
      THEN 'Legacy write-off without positive evidence. Review exchange history and cash-flow records before resuming.'
      ELSE 'Legacy final order has missing fills. Review exchange history, ledger and cash flows before resuming.'
    END,
    resolved_at = NULL,
    updated_at = now()
WHERE status = 'NOT_ACCEPTED'
   OR (status IN ('FILLED', 'CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH', 'REJECTED')
       AND ABS(executed_qty - (SELECT COALESCE(SUM(qty), 0) FROM live_fills WHERE order_id = live_orders.id))
           > 1e-9 * GREATEST(1, executed_qty));

DROP INDEX live_orders_open;
CREATE INDEX live_orders_open ON live_orders (account_id)
  WHERE dispatch_pending OR status IN ('INTENT','SUBMITTING','NEW','PARTIALLY_FILLED','UNKNOWN','RECONCILING','REVIEW_REQUIRED');
