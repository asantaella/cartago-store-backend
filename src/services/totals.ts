import {
  Cart,
  Order,
  ShippingMethod,
  TotalsService as MedusaTotalsService,
} from "@medusajs/medusa";
import { discountsForShippingMethodTotals } from "../utils/free-shipping-extra";

type ShippingMethodTotalsResult = Awaited<
  ReturnType<MedusaTotalsService["getShippingMethodTotals"]>
>;

/**
 * Overrides the native TotalsService (same registration name) so a shipping
 * method flagged by the store cart sync keeps the persisted surcharge when the
 * cart/order has a free shipping discount. Anything else is native.
 */
class TotalsService extends MedusaTotalsService {
  async getShippingMethodTotals(
    shippingMethod: ShippingMethod,
    cartOrOrder: Cart | Order,
    opts?: Parameters<MedusaTotalsService["getShippingMethodTotals"]>[2],
  ): Promise<ShippingMethodTotalsResult> {
    const discounts = await discountsForShippingMethodTotals(
      this.activeManager_,
      shippingMethod,
      cartOrOrder?.discounts,
    );
    const context =
      discounts === cartOrOrder?.discounts
        ? cartOrOrder
        : (Object.assign(
            Object.create(Object.getPrototypeOf(cartOrOrder)),
            cartOrOrder,
            { discounts },
          ) as Cart | Order);
    return super.getShippingMethodTotals(shippingMethod, context, opts);
  }
}

export default TotalsService;
