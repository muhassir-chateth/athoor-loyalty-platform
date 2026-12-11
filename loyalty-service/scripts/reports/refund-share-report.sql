-- READ-ONLY report (no writes). Loyalty rule A kept: refunds claw back points but never lower tier or lifetime spend.
-- Lists members whose refunded or cancelled order points exceed 50 % of their earned order points, for fraud review.
-- Output carries internal ids and numbers only (no email), so it can be shared with the reviewer.
SELECT c.id AS customer_id,
       c.tier,
       c.lifetime_spend_gbp,
       COALESCE(SUM(l.points) FILTER (WHERE l.entry_type = 'earn_order'), 0)                                   AS earned_order_points,
       COALESCE(-SUM(l.points) FILTER (WHERE l.reason IN ('refund_clawback', 'cancellation_clawback')), 0)      AS clawed_back_points,
       ROUND(100.0 * COALESCE(-SUM(l.points) FILTER (WHERE l.reason IN ('refund_clawback', 'cancellation_clawback')), 0)
             / NULLIF(SUM(l.points) FILTER (WHERE l.entry_type = 'earn_order'), 0), 1)                         AS clawback_pct
FROM customers c
JOIN ledger_entries l ON l.customer_id = c.id
GROUP BY c.id, c.tier, c.lifetime_spend_gbp
HAVING COALESCE(-SUM(l.points) FILTER (WHERE l.reason IN ('refund_clawback', 'cancellation_clawback')), 0)
       > 0.5 * NULLIF(SUM(l.points) FILTER (WHERE l.entry_type = 'earn_order'), 0)
ORDER BY clawback_pct DESC;
