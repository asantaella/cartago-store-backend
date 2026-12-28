import { Cart, CartService as MedusaCartService } from "@medusajs/medusa";

type AuthorizeContext = Record<string, unknown> & { cart_id: string };

/**
 * Overrides the native CartService (same registration name) in one thing: a
 * retry of the completion with ANOTHER idempotency key, after the order could
 * not be created, must not authorize or create the payment a second time.
 * Medusa would ask the provider again and then fail on the unique active
 * Payment of the cart (UniquePaymentActive). When the cart already has an
 * active Payment of the very same attempt, currency and amount, that Payment is
 * the one to use. Any other case (another attempt, another amount) stays native:
 * nothing is authorized, charged or cancelled here.
 */
class CartService extends MedusaCartService {
  async authorizePayment(
    cartOrId: string | Cart,
    context: AuthorizeContext = { cart_id: "" },
  ): Promise<Cart> {
    const cartId = typeof cartOrId === "string" ? cartOrId : cartOrId.id;

    return this.atomicPhase_(async (manager) => {
      const tx = this.withTransaction(manager);
      const active = await manager.query(
        "SELECT id FROM payment WHERE cart_id = $1 AND canceled_at IS NULL LIMIT 1",
        [cartId],
      );

      if (active.length > 0) {
        const cart = await tx.retrieveWithTotals(cartId, {
          relations: ["payment_sessions", "payment", "region"],
        });
        const { payment, payment_session: session } = cart;
        const attempt = session?.data?.id;
        // The Payment that was loaded is THE active one of the cart, not an
        // earlier (cancelled) one that happens to look the same.
        if (
          cart.total > 0 &&
          payment &&
          payment.id === active[0].id &&
          !payment.canceled_at &&
          session?.status === "authorized" &&
          typeof attempt === "string" &&
          payment.provider_id === session.provider_id &&
          payment.data?.id === attempt &&
          payment.currency_code?.toLowerCase() ===
            cart.region?.currency_code?.toLowerCase() &&
          payment.amount === cart.total
        ) {
          cart.payment_authorized_at = new Date();
          await manager.query(
            "UPDATE cart SET payment_authorized_at = $2 WHERE id = $1",
            [cartId, cart.payment_authorized_at],
          );
          return cart;
        }
      }

      return MedusaCartService.prototype.authorizePayment.call(
        tx,
        cartOrId,
        context,
      );
    });
  }
}

export default CartService;
