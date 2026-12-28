import { NextFunction, Response } from "express";
import { MedusaRequest } from "@medusajs/medusa";
import {
  extractCartFromBody,
  applyStandardPricingRestoration,
  resolveSpanishTaxService,
  getTaxContext,
  hasStaleStandardPricing,
  log,
  logError,
  keepingSessionAgreement,
  presentCartForTaxZone,
} from "./cart-pricing-helpers";

/**
 * Middleware que recalcula los precios del carrito en las respuestas GET
 * según el código postal de la dirección de envío para zonas con tax 0%.
 *
 * Una lectura no escribe precios ni llama al proveedor de pago: solo calcula
 * la respuesta sobre lo persistido. Los precios se fijan al mutar el carrito,
 * antes de abrir una sesión de pago y al completar (adjustCartPricesInDb).
 */
export async function adjustCartPricingOnGet(
  req: MedusaRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const originalJson = res.json.bind(res);
  const spanishTaxService = resolveSpanishTaxService(req);

  res.json = function (body: unknown) {
    if (!spanishTaxService) {
      return originalJson(body);
    }

    try {
      const pending = present(req, body, spanishTaxService);
      if (pending) {
        pending.finally(() => originalJson(body));
        return res as unknown as Response;
      }
    } catch (error) {
      logError("Error in adjustCartPricingOnGet", error);
    }
    return originalJson(body);
  };

  next();
}

function present(
  req: MedusaRequest,
  body: unknown,
  spanishTaxService: NonNullable<ReturnType<typeof resolveSpanishTaxService>>,
): Promise<void> | void {
  const { cart, isDraftOrder } = extractCartFromBody(body);
  log(`GET intercepted - isDraftOrder=${isDraftOrder}, cart=${cart?.id || "null"}`);
  if (!cart) return;

  const taxContext = getTaxContext(cart, spanishTaxService);
  if (!taxContext) {
    log(`GET cart ${cart.id} - no postal code, skipping`);
    return;
  }

  log(
    `GET ${isDraftOrder ? "draft_order" : "cart"} ${cart.id} - ` +
      `postal=${taxContext.postalCode} isTaxExempt=${taxContext.isTaxExempt} ` +
      `territory=${taxContext.territoryType}`,
  );

  if (taxContext.isTaxExempt) return presentCartForTaxZone(req, cart, taxContext);
  if (hasStaleStandardPricing(cart)) {
    keepingSessionAgreement(cart, () => applyStandardPricingRestoration(cart, taxContext));
  }
}
