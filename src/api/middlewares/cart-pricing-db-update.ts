import {
  CartEntity,
  LineItemEntity,
  ShippingMethodEntity,
  TransactionManager,
  Manager,
  cartHasFreeShipping,
  loadCartWithRelations,
  getAdjustedPrice,
  isValidPrice,
  updateCartMetadata,
  syncCartShippingExtra,
  log,
} from "./cart-pricing-helpers";
import { hasFreeShippingExtraMarker } from "../../utils/free-shipping-extra";
import { withOpenCartLock } from "../../utils/cart-payment-sync";

type TaxZone = {
  isTaxExempt: boolean;
  postalCode: string;
  territoryType: string;
};

export type SettleResult = {
  /** The cart has an order, or is a draft order: nothing of it is touched. */
  closed: boolean;
};

type Scope = { resolve: (name: string) => unknown };

/** Relations the surcharge needs: items, their variants, the methods and their options, the discounts. */
const SURCHARGE_RELATIONS = [
  "items",
  "items.variant",
  "shipping_methods",
  "shipping_methods.shipping_option",
  "discounts",
  "discounts.rule",
];

/**
 * Persists the variant shipping surcharge of the cart (SUM of
 * shipping_option_price_extra x quantity, or the free-shipping carry-over)
 * in its shipping methods and tells whether any price changed. ONLY the
 * surcharge: no tax-zone adjustment. Must run under the cart lock. Draft
 * orders are left alone.
 */
export async function settleShippingSurcharge(
  tm: unknown,
  cartId: string,
): Promise<boolean> {
  const cart = await loadCartWithRelations(
    tm as TransactionManager,
    cartId,
    SURCHARGE_RELATIONS,
  );
  if (!cart || cart.type === "draft_order") return false;
  return persistSurcharge(tm as TransactionManager, cart);
}

async function persistSurcharge(
  tm: TransactionManager,
  cart: CartEntity,
): Promise<boolean> {
  const repo = tm.getRepository<ShippingMethodEntity>("ShippingMethod");
  let changed = false;
  for (const { method, before } of syncCartShippingExtra(cart)) {
    await repo.save(method);
    changed = true;
    log(
      `Synced shipping extra for method ${method.id}: ` +
        `price: ${before.price} → ${method.price} cents`,
    );
  }
  return changed;
}

/**
 * The ONE place that fixes and persists the prices of an open cart, under the
 * cart lock and awaited: the variant shipping surcharge first, then the
 * tax-zone adjustment (it keeps the surcharge out of the zone arithmetic).
 * Idempotent. Draft orders and closed carts are left alone. Nothing here reads
 * or writes in the background: whoever needs final prices awaits this.
 *
 * Tax zone exempt: stores the original price and applies the adjusted one.
 * Tax zone standard: restores the original prices when they exist.
 */
export async function adjustCartPricesInDb(
  manager: Manager,
  cartId: string,
  taxZone: TaxZone | null | ((cart: CartEntity) => TaxZone | null),
  scope: Scope,
): Promise<SettleResult> {
  return withOpenCartLock(manager, cartId, async (tm) => {
    if (!tm) return { closed: true };

    const cart = await loadCartWithRelations(tm as TransactionManager, cartId, [
      ...SURCHARGE_RELATIONS,
      "items.adjustments",
      "shipping_address",
      "region",
    ]);
    if (!cart || cart.type === "draft_order") return { closed: true };

    await persistSurcharge(tm as TransactionManager, cart);

    const zone = typeof taxZone === "function" ? taxZone(cart) : taxZone;
    if (zone) {
      const itemsUpdated = await adjustToTaxZone(tm as TransactionManager, cart, zone);
      if (itemsUpdated > 0) {
        // The line prices changed: the discounts follow with Medusa's own rule,
        // exactly as if the code were applied again in this zone.
        const cartService = scope.resolve("cartService") as {
          withTransaction: (tm: unknown) => {
            refreshAdjustments_: (cart: CartEntity) => Promise<void>;
          };
        };
        await cartService.withTransaction(tm).refreshAdjustments_(cart);
      }
      await updateCartMetadata(tm as TransactionManager, cartId, zone.territoryType, false);
    }
    return { closed: false };
  });
}

/** Writes the zone prices of the items and shipping methods; returns the items changed. */
async function adjustToTaxZone(
  tm: TransactionManager,
  cart: CartEntity,
  { isTaxExempt }: TaxZone,
): Promise<number> {
  const hasFreeShipping = cartHasFreeShipping(cart);
  let itemsUpdated = 0;
  let shippingUpdated = 0;

  // Actualizar Items
  if (Array.isArray(cart.items) && cart.items.length > 0) {
    for (const item of cart.items) {
      if (!isValidPrice(item.unit_price)) continue;

      if (!item.metadata) item.metadata = {};

      let originalPrice = item.metadata.original_unit_price as number;
      let targetPrice: number;

      if (isTaxExempt) {
        // ZONA TAX-EXEMPT: Guardar original y aplicar precio ajustado
        if (originalPrice === undefined) {
          // Primera vez que se ajusta: el unit_price actual es el original con IVA
          originalPrice = item.unit_price;
          item.metadata.original_unit_price = originalPrice;
          log(
            `DB Update: item ${item.id} stored original price: ${originalPrice} cents`
          );
        }
        targetPrice = getAdjustedPrice(originalPrice);
        item.metadata.adjusted_unit_price = targetPrice;
      } else {
        // ZONA STANDARD: Restaurar precio original si existe
        if (originalPrice !== undefined) {
          targetPrice = originalPrice;
          // NO borrar original_unit_price, mantenerlo como referencia permanente
          // Solo borrar adjusted_unit_price
          delete item.metadata.adjusted_unit_price;
        } else {
          // No hay precio original guardado, mantener el actual
          targetPrice = item.unit_price;
        }
      }

      // Aplicar cambio si es necesario
      if (item.unit_price !== targetPrice) {
        log(
          `DB Update: item ${item.id} price: ${item.unit_price} -> ${targetPrice} ` +
            `(Exempt: ${isTaxExempt}, Original: ${originalPrice || "none"})`
        );
        item.unit_price = targetPrice;
        await tm.getRepository<LineItemEntity>("LineItem").save(item);
        itemsUpdated++;
      }
    }
  }

  // Actualizar Shipping Methods
  if (
    Array.isArray(cart.shipping_methods) &&
    cart.shipping_methods.length > 0
  ) {
    for (const method of cart.shipping_methods) {
      if (hasFreeShipping || hasFreeShippingExtraMarker(method)) continue;
      if (!method.data) method.data = {};

      let originalPrice = method.data.original_price as number;
      let targetPrice: number;

      if (isTaxExempt) {
        // ZONA TAX-EXEMPT: Guardar original y aplicar precio ajustado
        if (originalPrice === undefined) {
          // Primera vez que se ajusta: el price actual es el original SIN el extra de variante
          // (el extra se gestiona por separado en shipping_extra_total)
          const existingExtra = (method.data.shipping_extra_total as number) ?? 0;
          originalPrice = method.price - existingExtra;
          method.data.original_price = originalPrice;
          log(
            `DB Update: shipping ${method.id} stored original price: ${originalPrice} cents ` +
              `(price=${method.price}, extra=${existingExtra})`
          );
        }
        const existingExtra = (method.data.shipping_extra_total as number) ?? 0;
        targetPrice = getAdjustedPrice(originalPrice) + existingExtra;
        method.data.adjusted_price = getAdjustedPrice(originalPrice);
      } else {
        // ZONA STANDARD: Restaurar precio original si existe
        if (originalPrice !== undefined) {
          const existingExtra = (method.data.shipping_extra_total as number) ?? 0;
          targetPrice = originalPrice + existingExtra;
          // NO borrar original_price, mantenerlo como referencia permanente
          // Solo borrar adjusted_price
          delete method.data.adjusted_price;
        } else {
          // No hay precio original guardado, mantener el actual
          targetPrice = method.price;
        }
      }

      if (method.price !== targetPrice) {
        log(
          `DB Update: shipping ${method.id} price: ${method.price} -> ${targetPrice} ` +
            `(Exempt: ${isTaxExempt}, Original: ${originalPrice || "none"})`
        );
        method.price = targetPrice;

        const repo = tm.getRepository<ShippingMethodEntity>("ShippingMethod");
        await repo.save(method);
        shippingUpdated++;
      }
    }
  }

  if (itemsUpdated > 0 || shippingUpdated > 0) {
    log(
      `Synced DB for cart ${cart.id}: Updated ${itemsUpdated} items and ${shippingUpdated} shipping methods ` +
        `(Tax Exempt: ${isTaxExempt})`,
    );
  }
  return itemsUpdated;
}
