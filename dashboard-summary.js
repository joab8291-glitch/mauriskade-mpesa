async function getAdminSummaryMetrics(pool) {
  const r = (await pool.query(
    `SELECT (SELECT count(*) FROM meters)::int AS meters,
            (SELECT count(*) FROM users WHERE meter_code IS NOT NULL)::int AS logins,
            (SELECT count(*) FROM users WHERE meter_code IS NULL AND rent_lease_id IS NOT NULL)::int AS rent_only_accounts,
            (SELECT count(*) FROM meters m WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.meter_code=m.meter_code))::int AS without_login,
            (SELECT count(*) FROM transactions WHERE status='NEEDS_REVIEW')::int AS needs_review,
            (SELECT count(*) FROM transactions WHERE last_error LIKE 'Amount mismatch%' AND status <> 'NEEDS_REVIEW')::int AS amount_mismatches,
            COALESCE(m.n, 0)::int AS topups_month, COALESCE(m.amt, 0)::bigint AS revenue_month, COALESCE(m.vol, 0)::float AS volume_month
       FROM (SELECT 1) one
       LEFT JOIN (SELECT count(*) AS n, sum(amount) AS amt, sum(water_volume) AS vol FROM transactions
                   WHERE status='TOKEN_ISSUED'
                     AND created_at >= date_trunc('month', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi') m ON true`
  )).rows[0];
  return {
    meters: r.meters,
    logins: r.logins,
    rentOnlyAccounts: r.rent_only_accounts,
    withoutLogin: r.without_login,
    needsReview: r.needs_review,
    amountMismatches: r.amount_mismatches,
    topupsMonth: r.topups_month,
    revenueMonth: Number(r.revenue_month),
    volumeMonth: Number(r.volume_month)
  };
}

module.exports = { getAdminSummaryMetrics };
