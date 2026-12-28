import { MedusaRequest } from "@medusajs/medusa";
import { NextFunction, Response } from "express";
import { log, logError } from "./cart-pricing-helpers";
import {
  cartLockedByPayment,
  quickProviderReadTimeoutMs,
  readRemotePayment,
  selectedSessionOf,
} from "../../utils/cart-payment-sync";

type Cart = Parameters<typeof selectedSessionOf>[0] & {
  type?: string | null;
  region_id?: string | null;
  shipping_address?: { country_code?: string | null; postal_code?: string | null } | null;
  discounts?: { code: string }[];
  gift_cards?: { code: string }[];
};

/** Routes whose every call changes what the customer owes. */
const ECONOMIC_ROUTES: { methods: string[]; path: RegExp }[] = [
  { methods: ["POST"], path: /^\/store\/carts\/[^/]+\/line-items\/?$/ },
  { methods: ["POST", "DELETE"], path: /^\/store\/carts\/[^/]+\/line-items\/[^/]+\/?$/ },
  { methods: ["POST"], path: /^\/store\/carts\/[^/]+\/shipping-methods\/?$/ },
  { methods: ["DELETE"], path: /^\/store\/carts\/[^/]+\/discounts\/[^/]+\/?$/ },
];
const CART_UPDATE_ROUTE = /^\/store\/carts\/[^/]+\/?$/;

const norm = (value: unknown) => String(value ?? "").trim().toLowerCase();
const codes = (list: unknown): string[] =>
  (Array.isArray(list) ? list : [])
    .map((entry) => norm((entry as { code?: string } | null)?.code))
    .filter(Boolean)
    .sort();
const sameCodes = (a: string[], b: string[]) => a.join("|") === b.join("|");

/** Whether an update of the cart (POST /store/carts/:id) changes what is owed. */
function updateChangesTotal(body: Record<string, unknown>, cart: Cart): boolean {
  if (body.region_id !== undefined && body.region_id !== cart.region_id) return true;
  if (body.discounts !== undefined && !sameCodes(codes(body.discounts), codes(cart.discounts))) {
    return true;
  }
  if (body.gift_cards !== undefined && !sameCodes(codes(body.gift_cards), codes(cart.gift_cards))) {
    return true;
  }
  const current = cart.shipping_address;
  if (body.country_code !== undefined && norm(body.country_code) !== norm(current?.country_code)) {
    return true;
  }
  const address = body.shipping_address;
  if (typeof address === "string") return true; // another saved address
  if (address && typeof address === "object") {
    const next = address as { country_code?: string; postal_code?: string };
    if (next.country_code !== undefined && norm(next.country_code) !== norm(current?.country_code)) {
      return true;
    }
    if (next.postal_code !== undefined && norm(next.postal_code) !== norm(current?.postal_code)) {
      return true;
    }
  }
  return false;
}

/**
 * Once the provider holds the customer's confirmed payment, a change that
 * alters the total (items, discounts, gift cards, shipping, region, country or
 * postal code) is refused BEFORE the native handler runs, so the cart stays
 * intact and the customer is told clearly. Changes without economic effect
 * (e-mail, phone, the same address) and the completion pass.
 *
 * If the provider cannot be read the change passes: the last gate, before an
 * order exists, protects the money. A confirmation landing right between this
 * check and the change is also left to that gate (it refuses, with a log).
 */
export async function blockEconomicChangeAfterPayment(
  req: MedusaRequest,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const path = (req.originalUrl || req.path || "").split("?")[0];
    const always = ECONOMIC_ROUTES.some(
      (route) => route.methods.includes(req.method) && route.path.test(path),
    );
    const maybe =
      ["POST", "PATCH"].includes(req.method) && CART_UPDATE_ROUTE.test(path);
    if (!always && !maybe) {
      next();
      return;
    }

    const cartId = /\/store\/carts\/([^/]+)/.exec(path)?.[1] ?? "";
    const cart = (await (
      req.scope.resolve("cartService") as {
        retrieve: (id: string, config: { relations: string[] }) => Promise<Cart>;
      }
    ).retrieve(cartId, {
      relations: ["payment_sessions", "shipping_address", "discounts", "gift_cards"],
    })) as Cart;
    const session = selectedSessionOf(cart);
    // Draft orders are managed by the admin: nothing here applies to them.
    if (cart.type === "draft_order" || !session) {
      next();
      return;
    }

    const remote = await readRemotePayment(
      req.scope,
      session.provider_id,
      session.data,
      quickProviderReadTimeoutMs(),
    );
    if (!remote?.locked) {
      next();
      return;
    }
    if (!always && !updateChangesTotal((req.body ?? {}) as Record<string, unknown>, cart)) {
      next();
      return;
    }
    log(`Cart ${cartId}: ${req.method} ${path} refused, the payment is already confirmed`);
    next(cartLockedByPayment());
  } catch (error) {
    // Unreadable provider or cart: do not block the customer, the gate decides.
    logError("Could not check the payment before changing the cart", error);
    next();
  }
}
