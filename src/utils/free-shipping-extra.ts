/**
 * Free shipping discounts and the per-variant shipping surcharge.
 *
 * A `free_shipping` discount waives the shipping option price, but the sum of
 * `variant.shipping_option_price_extra * quantity` is still charged. The store
 * cart sync persists that surcharge as the method price and flags the method
 * with FREE_SHIPPING_EXTRA_MARKER in `ShippingMethod.data`, so the Medusa
 * totals services (which zero any shipping method of a cart/order that has a
 * free shipping discount) know the persisted price must be kept.
 *
 * Methods without the marker (draft orders, historical orders, carts never
 * synced) keep the native Medusa behaviour.
 */
export const FREE_SHIPPING_EXTRA_MARKER = "free_shipping_extra_only";
/** Keys of `ShippingMethod.data` written only by the cart sync. */
export const RESERVED_SHIPPING_DATA_KEYS = [
  FREE_SHIPPING_EXTRA_MARKER,
  "shipping_extra_total",
] as const;

const FREE_SHIPPING_RULE_TYPE = "free_shipping";

type DiscountLike = { rule?: { type?: unknown } | null };

export function isFreeShippingDiscount(discount: DiscountLike): boolean {
  return discount?.rule?.type === FREE_SHIPPING_RULE_TYPE;
}

export function hasFreeShippingDiscount(
  discounts: DiscountLike[] | null | undefined,
): boolean {
  return Array.isArray(discounts) && discounts.some(isFreeShippingDiscount);
}

export function hasFreeShippingExtraMarker(
  method: { data?: Record<string, unknown> | null } | null | undefined,
): boolean {
  return method?.data?.[FREE_SHIPPING_EXTRA_MARKER] === true;
}

/** Copy of a client supplied `data` object without the keys the sync owns. */
export function withoutReservedShippingData(
  data: unknown,
): Record<string, unknown> | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return undefined;
  }
  const clean: Record<string, unknown> = { ...(data as object) };
  for (const key of RESERVED_SHIPPING_DATA_KEYS) delete clean[key];
  return clean;
}

type MethodOwner = {
  data?: Record<string, unknown> | null;
  cart_id?: string | null;
  order_id?: string | null;
};

type QueryRunner = {
  query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
};

/**
 * Draft orders (and the orders made from them) never use the marker: their
 * free shipping stays the native one. Only a marked method pays this query.
 */
export async function isDraftOwnedShippingMethod(
  runner: QueryRunner,
  method: MethodOwner,
): Promise<boolean> {
  if (!method.cart_id && !method.order_id) return false;
  const rows = await runner.query(
    `SELECT 1 FROM cart WHERE id = $1 AND type = 'draft_order'
     UNION ALL
     SELECT 1 FROM "order" WHERE id = $2 AND draft_order_id IS NOT NULL
     LIMIT 1`,
    [method.cart_id ?? null, method.order_id ?? null],
  );
  return rows.length > 0;
}

/**
 * Discounts to hand to the native shipping totals of one method: the free
 * shipping ones are dropped when the method of a store cart/order carries the
 * marker.
 */
export async function discountsForShippingMethodTotals<T extends DiscountLike>(
  runner: QueryRunner,
  method: MethodOwner | null | undefined,
  discounts: T[] | null | undefined,
): Promise<T[] | null | undefined> {
  if (
    !Array.isArray(discounts) ||
    !hasFreeShippingExtraMarker(method) ||
    !discounts.some(isFreeShippingDiscount) ||
    (await isDraftOwnedShippingMethod(runner, method as MethodOwner))
  ) {
    return discounts;
  }
  return discounts.filter((discount) => !isFreeShippingDiscount(discount));
}
