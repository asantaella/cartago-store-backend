/**
 * Saves a cart without re-saving its in-memory payment sessions.
 *
 * `Cart.payment_sessions` is a cascading relation. `setPaymentSessions` stores
 * the new session amount through its own repository, so saving the cart with
 * the sessions loaded before that call would overwrite the amount with the
 * stale one. The sessions are reloaded afterwards for the response.
 */
export async function saveCartKeepingPaymentSessions(
  manager: any,
  cart: any,
): Promise<void> {
  const hadPaymentSessions = Array.isArray(cart.payment_sessions);
  if (hadPaymentSessions) cart.payment_sessions = undefined;

  await manager.getRepository("Cart").save(cart);

  if (!hadPaymentSessions) return;
  cart.payment_sessions = await manager
    .getRepository("PaymentSession")
    .find({ where: { cart_id: cart.id } });
  cart.payment_session = cart.payment_sessions.find(
    (session: any) => session.is_selected,
  );
}
