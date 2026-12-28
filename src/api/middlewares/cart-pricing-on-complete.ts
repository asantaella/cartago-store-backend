import { NextFunction, Response } from "express";
import { MedusaRequest } from "@medusajs/medusa";
import {
  Manager,
  resolveSpanishTaxService,
  resolveManager,
  getTaxContext,
  log,
  logError,
} from "./cart-pricing-helpers";
import { adjustCartPricesInDb } from "./cart-pricing-db-update";
import { invalidateCartCache } from "./cart-shipping-extra-on-post";
import {
  cartNotSettled,
  isPaymentMismatch,
  reconcilePaymentBeforeClosing,
} from "../../utils/cart-payment-sync";

/**
 * Intercepts POST /store/carts/:id/complete. The prices are settled with the
 * same function every other route uses (adjustCartPricesInDb: variant
 * surcharge, then tax-zone prices), BEFORE the order exists so the order and
 * its notifications carry the final values; then the provider must hold the
 * cart total, or the request fails with a recoverable error and no order is
 * created. A cart that cannot be settled never continues to the closing.
 */
export async function persistCartPricingOnComplete(
  req: MedusaRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const cartId = req.params.id as string;
    const manager = resolveManager(req);
    if (!cartId || !manager) {
      next();
      return;
    }

    log(`COMPLETE cart ${cartId} - Persisting prices before order creation`);
    const spanishTaxService = resolveSpanishTaxService(req);
    const settled = await adjustCartPricesInDb(
      manager as Manager,
      cartId,
      (cart) => (spanishTaxService ? getTaxContext(cart, spanishTaxService) : null),
      req.scope,
    );
    if (settled.closed) {
      // The cart already has an order (or is a draft order): nothing of it is
      // touched, the order creation answers with that order.
      log(`Cart ${cartId} is closed or a draft, leaving it untouched`);
      next();
      return;
    }

    // Every completion checks the payment against the cart total, also when
    // nothing changed now: an earlier attempt may have left them apart.
    const result = await reconcilePaymentBeforeClosing(req.scope, cartId);
    log(`Cart ${cartId} payment reconciled: ${result}`);

    // Medusa must read the settled prices, not a cached cart.
    await invalidateCartCache(req, cartId);
    next();
  } catch (error) {
    if (isPaymentMismatch(error)) {
      // Payment and cart disagree: no order, the customer can retry.
      next(error);
      return;
    }
    logError(`Error in persistCartPricingOnComplete`, error);
    next(cartNotSettled());
  }
}
