import { Cart, Order, OrderService as MedusaOrderService } from "@medusajs/medusa";
import { settleShippingSurcharge } from "../api/middlewares/cart-pricing-db-update";
import {
  assertPaymentMatchesCart,
  isCartClosed,
  lockCart,
  PAYMENT_TOTALS,
  stripShippingSurcharge,
} from "../utils/cart-payment-sync";

/**
 * Overrides the native OrderService (same registration name). Every way of
 * closing a cart (the /complete route, the Stripe subscriber, the PayPal hook)
 * ends in createFromCart, so this is the one place that, before the order
 * exists, serializes with the cart sync and checks that the authorized payment
 * (local and at the provider) equals the cart total. Anything else is native.
 */
class OrderService extends MedusaOrderService {
  async createFromCart(cartOrId: string | Cart): Promise<Order> {
    const cartId = typeof cartOrId === "string" ? cartOrId : cartOrId.id;

    return this.atomicPhase_(async (manager) => {
      // Released with the closing transaction: a sync waiting for it then
      // finds the order and leaves the shipping methods alone.
      await lockCart(manager, cartId);
      if (!(await isCartClosed(manager, cartId))) {
        const cartService = this.cartService_.withTransaction(manager);
        // What is owed is decided here, under the lock and before comparing:
        // the variant surcharge comes from the items, whether or not any
        // earlier request settled it (a settle that never ran, or died).
        // Only the surcharge: the tax-zone prices are not touched here.
        await settleShippingSurcharge(manager, cartId);
        const cart = await cartService.retrieveWithTotals(
          cartId,
          { relations: ["region", "payment"] },
          PAYMENT_TOTALS,
        );
        // The provider is read inside the closing transaction and the cart
        // lock on purpose: Medusa authorizes the payment at the provider in
        // this same transaction, and only here, with the lock, can the
        // surcharge be taken out atomically with the order creation. The read
        // is bounded by PAYMENT_PROVIDER_READ_TIMEOUT_MS (15 s by default);
        // on timeout there is no order and the lock is released with the
        // rollback.
        await assertPaymentMatchesCart(
          { resolve: () => this.paymentProviderService_ },
          cart,
          {
            withoutSurcharge: async () =>
              (await stripShippingSurcharge(manager, cartId)) === 0
                ? null
                : this.cartService_
                    .withTransaction(manager)
                    .retrieveWithTotals(
                      cartId,
                      { relations: ["region", "payment"] },
                      PAYMENT_TOTALS,
                    ),
            setPaymentAmount: async (paymentId, amount) => {
              await manager.query("UPDATE payment SET amount = $2 WHERE id = $1", [
                paymentId,
                amount,
              ]);
            },
          },
        );
      }
      // By id, not the cart the caller loaded before the lock: native reads
      // it again here, after any repair, so the order and its shipping
      // methods carry what the gate checked.
      return MedusaOrderService.prototype.createFromCart.call(
        this.withTransaction(manager),
        cartId,
      );
    });
  }
}

export default OrderService;
