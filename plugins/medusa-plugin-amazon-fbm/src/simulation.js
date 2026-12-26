const issue = (code, message) => ({ code, message });

// Proposals never become held/debited state. Closed history has no stock effect.
function simulateLine(order, line, cutoff) {
  if (order.purchased_at < cutoff || ["shipped", "canceled"].includes(order.status)) {
    return { effect: "informational", units: 0, status: "informational", issues: [] };
  }
  if (line._missing) return { effect: "review_required", units: 0, status: "review_required",
    issues: [issue("missing_line", "A previously observed line is missing; no cancellation or release inferred.")] };
  if (line.ordered_units === null || line.seller_sku === null) {
    return { effect: "review_required", units: 0, status: "review_required",
      issues: [issue("incomplete_line", "SKU or ordered quantity is unavailable; no stock effect proposed.")] };
  }
  const units = line.ordered_units - line.confirmed_canceled_units;
  if (line.shipped_units + line.confirmed_canceled_units > line.ordered_units || order.status === "unknown") {
    return { effect: "review_required", units: 0, status: "review_required",
      issues: [issue("uncertain_allocation", "Authoritative allocation requires review.")] };
  }
  const effect = order.status === "pending" ? "hold" : "debit";
  return { effect, units, status: "pending", issues: [issue(`dry_run_${effect}`, `Dry-run ${effect}: ${units} units; nothing applied.`)] };
}
module.exports = { simulateLine, issue };
