import { MedusaRequest } from "@medusajs/medusa";
import { NextFunction, Response } from "express";
import { withoutReservedShippingData } from "../../utils/free-shipping-extra";

/**
 * The shipping method `data` sent by a storefront is stored as is. These keys
 * are written by the server only (surcharge amount and free shipping marker),
 * so whatever a client sends under them is dropped before it reaches the cart.
 */
export function discardReservedShippingMethodData(
  req: MedusaRequest,
  _res: Response,
  next: NextFunction,
): void {
  const body = req.body as { data?: unknown } | undefined;
  // Anything that is not an object is left to the route validation.
  const clean = withoutReservedShippingData(body?.data);
  if (body && clean) body.data = clean;
  next();
}
