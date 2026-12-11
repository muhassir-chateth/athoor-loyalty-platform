-- READ-ONLY report (no writes). Loyalty rule A kept: orders/paid for an unseen customer creates and credits them.
-- Lists customers who earned order points but never received a signup bonus (created via orders/paid, or a missed customers/create).
SELECT c.id AS customer_id,
       c.created_at,
       c.referral_code IS NOT NULL AS has_referral_code,
       COUNT(*) FILTER (WHERE l.entry_type = 'earn_order')   AS paid_orders_credited,
       COALESCE(SUM(l.points) FILTER (WHERE l.entry_type = 'earn_order'), 0) AS order_points
FROM customers c
JOIN ledger_entries l ON l.customer_id = c.id
GROUP BY c.id, c.created_at, c.referral_code
HAVING COUNT(*) FILTER (WHERE l.entry_type = 'earn_order') > 0
   AND COUNT(*) FILTER (WHERE l.entry_type = 'earn_signup') = 0
ORDER BY c.created_at DESC;
