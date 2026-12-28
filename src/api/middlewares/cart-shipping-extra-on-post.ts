import { MedusaRequest } from "@medusajs/medusa";
import { MedusaError } from "@medusajs/utils";
import {
  defaultStoreCartFields,
  defaultStoreCartRelations,
} from "@medusajs/medusa/dist/api/routes/store/carts";
import { cleanResponseData } from "@medusajs/medusa/dist/utils/clean-response-data";
import { NextFunction, Response } from "express";
import {
  CartEntity,
  extractCartFromBody,
  getTaxContext,
  log,
  logError,
  presentCartForTaxZone,
  resolveManager,
  resolveSpanishTaxService,
} from "./cart-pricing-helpers";
import { adjustCartPricesInDb, SettleResult } from "./cart-pricing-db-update";
import {
  cartNotSettled,
  errorBody,
  PAYMENT_TOTALS,
  SESSION_RELATIONS,
  selectedSessionOf,
  sessionLagsBehind,
  sessionOutOfDate,
  syncSelectedPaymentSession,
} from "../../utils/cart-payment-sync";

type SettleCart = (cartId: string) => Promise<SettleResult>;

/** Routes that create, select or refresh a payment session. */
const PAYMENT_SESSION_ROUTE =
  /\/store\/carts\/[^/?#]+\/payment-session(?:s|-context)?(?:[/?#]|$)/;

/**
 * Prices are final before a payment starts, and stay final after every
 * mutation of the cart:
 *  - on the routes that create/select/refresh a payment session the cart is
 *    settled BEFORE the native handler (Medusa reads the cart before opening
 *    its transaction, so a later write would not reach the session);
 *  - after any other mutation the cart is settled, the selected payment session
 *    is brought to the new total (also when the session just lags behind, e.g.
 *    after a crash) and the response is read again from what was persisted.
 *
 * The cart always says what is owed: when the provider does not confirm the
 * new total, or the prices cannot be settled, the prices stay and the request
 * answers a recoverable 422 (never a success that hides the difference). The
 * next mutation, session creation or /complete repairs it.
 */
export async function adjustCartShippingExtraOnPost(
  req: MedusaRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const requestPath = req.originalUrl || req.path || "";
    // The hook is mounted on "/store/carts/*", where Express exposes no ":id"
    // param, so the id also comes from the URL.
    const cartId =
      (req.params?.id as string | undefined) ??
      /\/store\/carts\/([^/?#]+)/.exec(requestPath)?.[1] ??
      "";
    if (/\/store\/carts\/[^/]+\/complete\/?$/.test(requestPath)) {
      next();
      return;
    }

    const manager = resolveManager(req);
    if (!manager || !cartId) {
      next();
      return;
    }

    const taxService = resolveSpanishTaxService(req);
    const settle: SettleCart = (id) =>
      adjustCartPricesInDb(
        manager,
        id,
        (cart) => (taxService ? getTaxContext(cart, taxService) : null),
        req.scope,
      );

    if (req.method !== "DELETE" && PAYMENT_SESSION_ROUTE.test(requestPath)) {
      // A failure here must stop the request: a session must not start on
      // prices that are not final.
      const settled = await settle(cartId);
      if (!settled.closed) await invalidateCartCache(req, cartId);
    }

    const originalJson = res.json.bind(res);
    const fail = (error: MedusaError) => {
      res.status(422);
      return originalJson(errorBody(error));
    };
    res.json = function (body: unknown) {
      settleResponse(req, cartId, body, settle)
        .then((error) => (error ? fail(error) : originalJson(body)))
        .catch((error) => {
          // The native mutation is already saved: do not answer it as a success.
          logError("Error settling the cart response", error);
          return fail(cartNotSettled());
        });
      return res as unknown as Response;
    };

    next();
  } catch (error) {
    logError("Error in adjustCartShippingExtraOnPost", error);
    next(cartNotSettled());
  }
}

export async function invalidateCartCache(
  req: MedusaRequest,
  cartId: string,
): Promise<void> {
  try {
    const cacheService = req.scope.resolve("cacheService") as {
      invalidate?: (key: string) => Promise<void>;
    };
    await cacheService?.invalidate?.(`cart_${cartId}`);
  } catch (error) {
    logError(`Error invalidating cart cache for ${cartId}`, error);
  }
}

/**
 * Brings the selected payment session to the persisted total when it lags
 * behind. Returns the recoverable error when the provider did not confirm the
 * new total (refused it, or could not be asked): the prices are NOT undone,
 * they are what is owed.
 */
async function syncPaymentWithCart(
  req: MedusaRequest,
  cartId: string,
): Promise<MedusaError | null> {
  try {
    const cart = await (
      req.scope.resolve("cartService") as {
        retrieveWithTotals: (
          id: string,
          config: { relations: string[] },
          totals: { force_taxes: boolean },
        ) => Promise<Parameters<typeof selectedSessionOf>[0]>;
      }
    ).retrieveWithTotals(cartId, { relations: SESSION_RELATIONS }, PAYMENT_TOTALS);
    const session = selectedSessionOf(cart);
    // The session may lag behind after price changes, a crash after the prices
    // were saved, or an update the provider never confirmed.
    if (!session || !(await sessionLagsBehind(req.scope, cart, session))) {
      return null;
    }

    const result = await syncSelectedPaymentSession(req.scope, cartId);
    if (result.outcome === "rejected" || result.outcome === "unknown") {
      logError(
        `Payment provider did not confirm the new amount for cart ${cartId} (${result.outcome})`,
        result.error,
      );
      return sessionOutOfDate();
    }
    return null;
  } catch (error) {
    logError(`Error syncing the payment session of cart ${cartId}`, error);
    return sessionOutOfDate();
  }
}

/**
 * How Medusa reads the cart for the answer of each route. The answer is read
 * again after the settle, with the same options as the native route: taxes
 * forced where it forces them (a region with automatic taxes off would
 * otherwise answer a total without taxes), and the relations it loads.
 */
function responseRead(method: string, requestPath: string) {
  const path = requestPath.split("?")[0].replace(/\/+$/, "");
  if (/\/taxes$/.test(path)) {
    return { config: {}, totals: { force_taxes: true }, availability: false };
  }
  if (/\/payment-sessions\/[^/]+\/refresh$/.test(path)) {
    return {
      config: {
        relations: [
          "region",
          "region.countries",
          "region.payment_providers",
          "shipping_methods",
          "payment_sessions",
          "shipping_methods.shipping_option",
        ],
      },
      totals: undefined,
      availability: false,
    };
  }
  if (method === "POST" && /\/payment-sessions$/.test(path)) {
    return {
      config: {
        select: defaultStoreCartFields,
        relations: [...defaultStoreCartRelations, "region.tax_rates", "customer"],
      },
      totals: { force_taxes: true },
      availability: true,
    };
  }
  return {
    config: {
      select: defaultStoreCartFields,
      relations: defaultStoreCartRelations,
    },
    totals: undefined,
    availability: true,
  };
}

/** The cart as Medusa answers it, read again from the persisted state. */
async function readCartResponse(req: MedusaRequest, cartId: string) {
  const read = responseRead(req.method, req.originalUrl || req.path || "");
  const cart = await (
    req.scope.resolve("cartService") as {
      retrieveWithTotals: (
        id: string,
        config: unknown,
        totals?: { force_taxes: boolean },
      ) => Promise<CartEntity>;
    }
  ).retrieveWithTotals(cartId, read.config, read.totals);
  if (read.availability) {
    await (
      req.scope.resolve("productVariantInventoryService") as {
        setVariantAvailability: (variants: unknown[], channel?: unknown) => Promise<void>;
      }
    ).setVariantAvailability(
      (cart.items ?? []).map((item) => item.variant),
      (cart as { sales_channel_id?: string }).sales_channel_id,
    );
  }
  return cleanResponseData(cart, []);
}

/** Settles the cart behind the response; returns the error to answer instead, if any. */
async function settleResponse(
  req: MedusaRequest,
  cartId: string,
  body: unknown,
  settle: SettleCart,
): Promise<MedusaError | null> {
  const { cart, isDraftOrder } = extractCartFromBody(body);
  if (!cart || isDraftOrder || cart.type === "draft_order") return null;

  const id = cart.id || cartId;
  const settled = await settle(id);
  // A closed cart has an order: its prices are the order's.
  if (settled.closed) return null;

  const error = await syncPaymentWithCart(req, id);
  // The cart is saved either way: the next read must not see a stale one.
  await invalidateCartCache(req, id);
  if (error) return error;

  // Always answer what is persisted: Medusa stored its own body (also for the
  // replay of an idempotency key) BEFORE this settle ran.
  const record = body as Record<string, unknown>;
  record.cart = await readCartResponse(req, id);
  if ("data" in record) record.data = record.cart;

  const answer = record.cart as CartEntity;
  const taxService = resolveSpanishTaxService(req);
  const taxContext = taxService ? getTaxContext(answer, taxService) : null;
  if (taxContext) await presentCartForTaxZone(req, answer, taxContext);
  return null;
}
