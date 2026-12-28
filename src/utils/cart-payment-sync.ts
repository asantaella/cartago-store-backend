import { MedusaError } from "@medusajs/utils";
import { FREE_SHIPPING_EXTRA_MARKER } from "./free-shipping-extra";

/**
 * Closing rules between a cart and its payment.
 *
 * The shipping surcharge changes the cart total after the customer may have
 * started (or finished) paying. The invariant kept here: an order is never
 * created with a total different from the amount the payment provider really
 * holds. Everything below reads the provider's own data (not the local copy of
 * the payment session) before deciding.
 */

/**
 * DECISION POINT (pending business confirmation).
 * When the customer already confirmed the payment at the total without the
 * surcharge and the provider can no longer change it, whatever the way the cart
 * is closed (/complete, Stripe subscriber, PayPal hook, retries):
 *  - true:  the order is closed at that confirmed total (no surcharge);
 *  - false: nothing is closed; an error asks for manual reconciliation.
 */
export const CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED = true;

export type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<any[]>;
};

type TransactionRunner<M extends Queryable> = {
  transaction: <T>(fn: (tm: M) => Promise<T>) => Promise<T>;
};

type Scope = { resolve: (name: string) => unknown };

/** Serializes the writers of one cart until the surrounding transaction ends. */
export async function lockCart(runner: Queryable, cartId: string) {
  await runner.query("SELECT pg_advisory_xact_lock(hashtext($1))", [cartId]);
}

/** A closed cart has an order (or completed_at): its shipping methods belong to the order. */
export async function isCartClosed(
  runner: Queryable,
  cartId: string,
): Promise<boolean> {
  const rows = await runner.query(
    `SELECT COALESCE((SELECT completed_at IS NOT NULL FROM cart WHERE id = $1), false)
         OR EXISTS (SELECT 1 FROM "order" WHERE cart_id = $1)
         OR EXISTS (SELECT 1 FROM shipping_method WHERE cart_id = $1 AND order_id IS NOT NULL)
         AS closed`,
    [cartId],
  );
  return rows[0]?.closed === true;
}

/** Runs `fn` in a transaction holding the cart lock; `fn` gets null if the cart is closed. */
export async function withOpenCartLock<M extends Queryable, T>(
  manager: TransactionRunner<M>,
  cartId: string,
  fn: (tm: M | null) => Promise<T>,
): Promise<T> {
  return manager.transaction(async (tm) => {
    await lockCart(tm, cartId);
    return fn((await isCartClosed(tm, cartId)) ? null : tm);
  });
}

export type RemotePayment = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  /** The provider no longer accepts an amount change. */
  locked: boolean;
};

const STRIPE_LOCKED = new Set(["requires_capture", "succeeded", "processing"]);
const PAYPAL_LOCKED = new Set(["COMPLETED"]);

export function isVerifiableProvider(providerId: string): boolean {
  return providerKind(providerId) !== null;
}

function providerKind(providerId: string): "stripe" | "paypal" | null {
  if (/paypal/i.test(providerId)) return "paypal";
  if (/stripe/i.test(providerId)) return "stripe";
  return null;
}

/** Upper bound of one provider read: it can run while the cart lock is held. */
export const DEFAULT_PROVIDER_READ_TIMEOUT_MS = 15000;

function providerReadTimeoutMs(): number {
  const configured = Number(process.env.PAYMENT_PROVIDER_READ_TIMEOUT_MS);
  return configured > 0 ? configured : DEFAULT_PROVIDER_READ_TIMEOUT_MS;
}

/**
 * Upper bound of the reads that only decide whether to keep going (the guard,
 * the "does the session lag" check): when they fail the request goes on and
 * the closing gate decides, so they must not add up to a client timeout.
 */
export const QUICK_PROVIDER_READ_TIMEOUT_MS = 4000;

export function quickProviderReadTimeoutMs(): number {
  return Math.min(QUICK_PROVIDER_READ_TIMEOUT_MS, providerReadTimeoutMs());
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out after ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ProviderLike = {
  retrievePayment: (data: Record<string, unknown>) => Promise<any>;
};

/**
 * What the provider itself says about a payment. Null for providers that cannot
 * be verified (manual, system): their local data is all there is. Throws when a
 * verifiable provider cannot be asked.
 */
export async function readRemotePayment(
  scope: Scope,
  providerId: string,
  data: Record<string, unknown> | null | undefined,
  timeoutMs: number = providerReadTimeoutMs(),
): Promise<RemotePayment | null> {
  const kind = providerKind(providerId);
  if (!kind) return null;
  const id = data?.id;
  if (typeof id !== "string" || !id) {
    // A verifiable gateway always has an attempt: without it nothing can be checked.
    throw new Error(`The ${providerId} payment has no attempt id to verify`);
  }

  const providers = scope.resolve("paymentProviderService") as {
    retrieveProvider: (id: string) => ProviderLike;
  };
  const provider = providers.retrieveProvider(providerId);
  // PayPal answers from the local copy when it already holds purchase_units:
  // asking by id only forces the real call.
  const raw = await withTimeout(
    provider.retrievePayment(kind === "paypal" ? { id } : data!),
    timeoutMs,
    `Reading the payment ${id} at ${providerId}`,
  );
  if (!raw || raw.error) {
    throw new Error(
      `Could not read the payment ${id} at ${providerId}: ${String(
        raw?.error ?? "no data",
      )}`,
    );
  }

  if (kind === "stripe") {
    return {
      id: String(raw.id),
      amount: Number(raw.amount),
      currency: String(raw.currency ?? "").toLowerCase(),
      status: String(raw.status),
      locked: STRIPE_LOCKED.has(raw.status),
    };
  }
  const unit = raw.purchase_units?.[0]?.amount;
  return {
    id: String(raw.id),
    // Two-decimal currencies only (the region currency of the store is EUR).
    amount: Math.round(Number(unit?.value) * 100),
    currency: String(unit?.currency_code ?? "").toLowerCase(),
    status: String(raw.status),
    locked: PAYPAL_LOCKED.has(raw.status),
  };
}

type CartForPayment = {
  id: string;
  total: number;
  region?: { currency_code?: string } | null;
  payment_sessions?: Array<{
    id: string;
    provider_id: string;
    amount: number | null;
    is_selected?: boolean | null;
    is_initiated?: boolean | null;
    data: Record<string, unknown>;
  }>;
};

export type SelectedSession = NonNullable<
  CartForPayment["payment_sessions"]
>[number];

export type SessionSync =
  | { outcome: "none"; target: number }
  | { outcome: "accepted"; target: number; remote: RemotePayment | null }
  | { outcome: "remote_ahead"; target: number; remote: RemotePayment }
  /** The provider answered and does not hold the cart total. */
  | { outcome: "rejected"; target: number; remote: RemotePayment; error: unknown }
  /**
   * Nobody can say what the provider holds: it did not answer, or the cart
   * kept changing under the sync. The prices stay, they are what is owed.
   */
  | { outcome: "unknown"; target: number; error: unknown };

/** How many times a sync follows a cart total that changed under it. */
export const MAX_SESSION_SYNC_ATTEMPTS = 3;

export const SESSION_RELATIONS = [
  "payment_sessions",
  "region",
  "customer",
  "billing_address",
  "shipping_address",
];

/**
 * The amount a payment is made for always counts the taxes, as Medusa does
 * when it creates the session (force_taxes): a region with automatic_taxes
 * off would otherwise give another total to the sync than to the order.
 */
export const PAYMENT_TOTALS = { force_taxes: true };

export function selectedSessionOf(
  cart: CartForPayment,
): SelectedSession | undefined {
  return cart.payment_sessions?.find(
    (session) => session.is_selected === true && session.is_initiated !== false,
  );
}

async function safeRead(
  scope: Scope,
  session: SelectedSession,
  timeoutMs?: number,
): Promise<RemotePayment | null> {
  try {
    return await readRemotePayment(scope, session.provider_id, session.data, timeoutMs);
  } catch {
    return null;
  }
}

/**
 * Whether the selected session is behind the cart total: its local amount
 * differs, or the provider (when it can be read, and is not holding confirmed
 * money, which no update can change) holds another amount. A provider that
 * cannot be read now is not a reason to fail an unrelated mutation: the last
 * gate checks again before an order exists.
 */
export async function sessionLagsBehind(
  scope: Scope,
  cart: CartForPayment,
  session: SelectedSession,
): Promise<boolean> {
  if (session.amount !== cart.total) return true;
  const remote = await safeRead(scope, session, quickProviderReadTimeoutMs());
  if (!remote || remote.locked) return false;
  const currency = cart.region?.currency_code?.toLowerCase();
  return remote.amount !== cart.total || (!!currency && remote.currency !== currency);
}

/**
 * Brings the selected payment session to the persisted cart total, touching
 * only that session (no session is created or deleted), and checks with the
 * provider that the amount was really accepted. The cart lock is not held
 * while the provider is called, so the total is read again afterwards and,
 * if another request changed it meanwhile, the sync is repeated (a small
 * number of times, then the state is "unknown").
 */
export async function syncSelectedPaymentSession(
  scope: Scope,
  cartId: string,
): Promise<SessionSync> {
  const cartService = scope.resolve("cartService") as {
    retrieveWithTotals: (
      id: string,
      config: { relations: string[] },
      totals?: { force_taxes: boolean },
    ) => Promise<CartForPayment>;
  };
  const providers = scope.resolve("paymentProviderService") as {
    updateSession: (
      session: SelectedSession,
      cart: CartForPayment,
    ) => Promise<SelectedSession>;
  };
  const load = () =>
    cartService.retrieveWithTotals(cartId, { relations: SESSION_RELATIONS }, PAYMENT_TOTALS);

  let cart = await load();
  for (let attempt = 1; ; attempt++) {
    const session = selectedSessionOf(cart);
    if (!session) return { outcome: "none", target: cart.total };

    const target = cart.total;
    let updated: SelectedSession | null = null;
    let failure: unknown = null;
    try {
      updated = await providers.updateSession(session, cart);
    } catch (error) {
      failure = error;
    }

    const remote = await safeRead(scope, updated ?? session);
    const currency = cart.region?.currency_code?.toLowerCase();
    const providerHolds =
      remote !== null &&
      remote.amount === target &&
      (!currency || remote.currency === currency);

    let result: SessionSync;
    if (failure === null && providerHolds) {
      result = { outcome: "accepted", target, remote };
    } else if (failure === null && remote === null && !isVerifiableProvider(session.provider_id)) {
      // A gateway that cannot be verified (manual): the local session is all there is.
      result = { outcome: "accepted", target, remote };
    } else if (providerHolds) {
      result = { outcome: "remote_ahead", target, remote: remote! };
    } else if (remote) {
      result = {
        outcome: "rejected",
        target,
        remote,
        error: failure ?? new Error("The provider did not take the new amount"),
      };
    } else {
      result = {
        outcome: "unknown",
        target,
        error: failure ?? new Error("The provider could not be read after the update"),
      };
    }

    const latest = await load();
    if (latest.total === target) return result;
    if (attempt >= MAX_SESSION_SYNC_ATTEMPTS) {
      return {
        outcome: "unknown",
        target: latest.total,
        error: new Error(`The cart total kept changing during ${attempt} syncs`),
      };
    }
    cart = latest;
  }
}

export const PAYMENT_AMOUNT_MISMATCH = "payment_amount_mismatch";
/** The provider already holds the customer's money for another amount: do not pay again. */
export const PAYMENT_CONFIRMED_MISMATCH = "payment_confirmed_amount_mismatch";

/** The provider has not confirmed the owed total (it refused or could not be asked). */
export const PAYMENT_SESSION_OUT_OF_DATE = "payment_session_out_of_date";
/** The cart changed but its prices could not be settled: reload it. */
export const CART_NOT_SETTLED = "cart_not_settled";
/** The payment is already confirmed: the change would alter what the customer owes. */
export const PAYMENT_CONFIRMED_CART_LOCKED = "payment_confirmed_cart_locked";

/**
 * Recoverable answers (HTTP 422, which the store client does not retry on its
 * own: it retries network errors, 409 and 5xx, and a retry of an applied
 * mutation would apply it twice). The change itself, if any, is already saved.
 */
export function sessionOutOfDate(): MedusaError {
  return new MedusaError(
    MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
    "Your cart was updated, but the payment provider has not confirmed the new total. Reload the cart and confirm the payment again.",
    PAYMENT_SESSION_OUT_OF_DATE,
  );
}

export function cartNotSettled(): MedusaError {
  return new MedusaError(
    MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
    "Your cart was updated, but its prices could not be finalised. Reload the cart before continuing.",
    CART_NOT_SETTLED,
  );
}

export function cartLockedByPayment(): MedusaError {
  return new MedusaError(
    MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
    "The payment is already confirmed: the cart can no longer change what you owe. Complete the order, or contact the shop.",
    PAYMENT_CONFIRMED_CART_LOCKED,
  );
}

/** The JSON body Medusa's error handler sends for a MedusaError. */
export function errorBody(error: MedusaError): {
  type: string;
  code?: string;
  message: string;
} {
  return { type: error.type, code: error.code, message: error.message };
}

export function isPaymentMismatch(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === PAYMENT_AMOUNT_MISMATCH || code === PAYMENT_CONFIRMED_MISMATCH;
}

/**
 * The payment cannot be authorized for this cart as it is: Medusa answers 422
 * with this message and code (a CONFLICT type would be rewritten to a generic
 * "retry with the Idempotency-Key" message). Recoverable: the customer
 * confirms the payment again.
 */
export function mismatch(message: string): MedusaError {
  return new MedusaError(
    MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
    message,
    PAYMENT_AMOUNT_MISMATCH,
  );
}

/**
 * The provider is already holding (or has taken) the customer's money for an
 * amount that cannot be the order total. Asking to confirm again would charge
 * twice: this needs manual reconciliation.
 */
export function confirmedMismatch(): MedusaError {
  return new MedusaError(
    MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
    "The payment was already confirmed for an amount different from the order total. Do not pay again: the shop will reconcile it manually.",
    PAYMENT_CONFIRMED_MISMATCH,
  );
}

/**
 * One searchable line per discrepancy for manual reconciliation (no personal
 * data: ids, amounts, currency and provider status only).
 */
export function logPaymentDiscrepancy(
  event: string,
  details: {
    cart_id: string;
    provider_id?: string;
    attempt?: string;
    status?: string;
    provider_amount?: number;
    currency?: string;
    payment_amount?: number;
    cart_total?: number;
    reason?: string;
  },
): void {
  console.error(`[payment-reconciliation] ${event} ${JSON.stringify(details)}`);
}

type PaymentOfCart = {
  id?: string;
  amount: number;
  provider_id: string;
  currency_code?: string;
  data: Record<string, unknown>;
};

type CartToClose = CartForPayment & {
  type?: string;
  payment?: PaymentOfCart | null;
};

/** What the last gate may do, inside the closing transaction, to close at the confirmed amount. */
export type ClosingRepair = {
  /**
   * Takes the variant surcharge out of the cart's shipping methods and
   * returns the cart read again, or null when there was no surcharge.
   */
  withoutSurcharge: () => Promise<CartToClose | null>;
  setPaymentAmount: (paymentId: string, amount: number) => Promise<void>;
};

/**
 * Removes the variant surcharge persisted in the shipping methods of an open
 * cart (price - shipping_extra_total, marker off). Same arithmetic that
 * produced the surcharge, so the result is the total the customer saw before
 * it. Must run under the cart lock, in the closing transaction.
 */
export async function stripShippingSurcharge(
  runner: Queryable,
  cartId: string,
): Promise<number> {
  const rows = await runner.query(
    `UPDATE shipping_method
        SET price = (price - (data->>'shipping_extra_total')::numeric)::int,
            data = (data - $2::text) || '{"shipping_extra_total":0}'::jsonb
      WHERE cart_id = $1 AND order_id IS NULL
        AND COALESCE((data->>'shipping_extra_total')::numeric, 0) > 0
      RETURNING id`,
    [cartId, FREE_SHIPPING_EXTRA_MARKER],
  );
  return rows.length;
}

/**
 * Last gate before an order exists (runs inside the closing transaction, with
 * the cart lock): the authorized payment, the provider and the cart must agree
 * on amount, currency and attempt. The decision depends only on the persisted
 * cart and on what the provider says, never on who changed what in this request.
 *
 * Money already confirmed at the provider for the cart total without the
 * surcharge is respected (CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED): the
 * surcharge is removed and the Payment amount aligned in this same transaction,
 * so no concurrent read can put it back before the order exists. Anything else
 * creates no order.
 */
export async function assertPaymentMatchesCart(
  scope: Scope,
  cart: CartToClose,
  repair?: ClosingRepair,
): Promise<"ok" | "kept_previous"> {
  if (cart.type === "draft_order" || !cart.payment) return "ok";
  const { payment } = cart;
  const regionCurrency = cart.region?.currency_code?.toLowerCase();
  const paymentCurrency = payment.currency_code?.toLowerCase();
  const currency = regionCurrency ?? paymentCurrency;
  const report = (event: string, remote: RemotePayment | null, reason?: string) =>
    logPaymentDiscrepancy(event, {
      cart_id: cart.id,
      provider_id: payment.provider_id,
      attempt: String(payment.data?.id ?? ""),
      status: remote?.status,
      provider_amount: remote?.amount,
      currency: remote?.currency ?? currency,
      payment_amount: payment.amount,
      cart_total: cart.total,
      reason,
    });

  // A free cart needs no payment, and a payment for money cannot close it.
  if (!cart.total) {
    if (!(payment.amount > 0)) return "ok";
    report("payment_for_empty_total", null);
    throw confirmedMismatch();
  }
  if (regionCurrency && paymentCurrency && regionCurrency !== paymentCurrency) {
    report("currency_differs", null, "payment currency differs from the region");
    throw mismatch(
      "The currency of the authorized payment is not the currency of the cart; please confirm the payment again.",
    );
  }

  let remote: RemotePayment | null;
  try {
    remote = await readRemotePayment(scope, payment.provider_id, payment.data);
  } catch (error) {
    report("provider_unreachable", null, (error as Error).message);
    throw mismatch(
      "The payment could not be verified with the provider; please try again.",
    );
  }

  const holds = (total: number) =>
    remote !== null &&
    remote.id === payment.data.id &&
    remote.amount === total &&
    (!currency || remote.currency === currency);

  if (!remote) {
    if (payment.amount === cart.total) return "ok";
    report("payment_amount_differs", null);
    throw mismatch(
      "The authorized payment does not match the cart total; please confirm the payment again.",
    );
  }
  if (payment.amount === cart.total && holds(cart.total)) return "ok";

  if (!remote.locked) {
    report("provider_amount_differs", remote);
    throw mismatch(
      "The amount held by the payment provider does not match the cart total; please confirm the payment again.",
    );
  }

  // The provider already holds the money for another amount.
  if (CLOSE_WITHOUT_SURCHARGE_WHEN_PAYMENT_CONFIRMED && repair) {
    const stripped = await repair.withoutSurcharge();
    if (stripped && holds(stripped.total)) {
      await repair.setPaymentAmount(payment.id as string, stripped.total);
      console.log(
        `[payment-reconciliation] cart ${cart.id} closes at the confirmed amount ${stripped.total} (without the surcharge)`,
      );
      return "kept_previous";
    }
  }
  report("confirmed_amount_mismatch", remote);
  throw confirmedMismatch();
}

export type ClosingReconciliation =
  /** Nothing to align (no session, or the provider already holds the cart total). */
  | "unchanged"
  /** The provider accepted the cart total. */
  | "synced";

/**
 * Before an order is created, makes the provider hold exactly the persisted
 * cart total, or answers with a recoverable conflict. The prices are never
 * reverted: the cart says what is owed.
 *
 * A payment the provider already holds (confirmed) is not touched here: the
 * last gate (assertPaymentMatchesCart, under the cart lock) decides whether it
 * closes the order at that amount or refuses. No database transaction is open
 * while the provider is called.
 */
export async function reconcilePaymentBeforeClosing(
  scope: Scope,
  cartId: string,
): Promise<ClosingReconciliation> {
  const cartService = scope.resolve("cartService") as {
    retrieveWithTotals: (
      id: string,
      config: { relations: string[] },
      totals?: { force_taxes: boolean },
    ) => Promise<CartForPayment>;
  };
  const cart = await cartService.retrieveWithTotals(
    cartId,
    { relations: SESSION_RELATIONS },
    PAYMENT_TOTALS,
  );
  const session = selectedSessionOf(cart);
  if (!session) return "unchanged";

  let remote: RemotePayment | null = null;
  try {
    remote = await readRemotePayment(scope, session.provider_id, session.data);
  } catch {
    // Verifiable provider that does not answer: the sync below finds out.
  }
  if (remote?.locked) return "unchanged";
  const currency = cart.region?.currency_code?.toLowerCase();
  if (
    remote &&
    remote.amount === cart.total &&
    (!currency || remote.currency === currency)
  ) {
    return "unchanged";
  }

  const sync = await syncSelectedPaymentSession(scope, cartId);
  if (sync.outcome === "accepted" || sync.outcome === "remote_ahead") {
    return "synced";
  }
  if (sync.outcome === "none") return "unchanged";
  throw mismatch(
    "The payment provider did not accept the new amount; please try again.",
  );
}
