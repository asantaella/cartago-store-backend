import {
  NewTotalsService as MedusaNewTotalsService,
  ShippingMethod,
} from "@medusajs/medusa";
import { discountsForShippingMethodTotals } from "../utils/free-shipping-extra";

type ShippingMethodTotalsResult = Awaited<
  ReturnType<MedusaNewTotalsService["getShippingMethodTotals"]>
>[string];

type ShippingTotalsOptions = Parameters<
  MedusaNewTotalsService["getShippingMethodTotals"]
>[1];

/**
 * Overrides the native NewTotalsService (same registration name) so a shipping
 * method flagged by the store cart sync keeps the persisted surcharge when the
 * cart/order has a free shipping discount. Anything else is native.
 */
class NewTotalsService extends MedusaNewTotalsService {
  protected async getShippingMethodTotals_(
    shippingMethod: ShippingMethod,
    options: Parameters<MedusaNewTotalsService["getShippingMethodTotals_"]>[1],
  ): Promise<ShippingMethodTotalsResult> {
    return super.getShippingMethodTotals_(shippingMethod, {
      ...options,
      discounts: await discountsForShippingMethodTotals(
        this.activeManager_,
        shippingMethod,
        options?.discounts,
      ),
    });
  }

  protected async getShippingMethodTotalsLegacy(
    shippingMethod: ShippingMethod,
    options: Required<Pick<ShippingTotalsOptions, "taxRate">> &
      ShippingTotalsOptions,
  ): Promise<ShippingMethodTotalsResult> {
    return super.getShippingMethodTotalsLegacy(shippingMethod, {
      ...options,
      discounts: await discountsForShippingMethodTotals(
        this.activeManager_,
        shippingMethod,
        options?.discounts,
      ),
    });
  }
}

export default NewTotalsService;
