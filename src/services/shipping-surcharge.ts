import { type CartEntity } from "../api/middlewares/cart-pricing-helpers";

/**
 * Applies Cartago's per-variant shipping surcharge without calculating cart
 * totals. Medusa remains responsible for the aggregate totals pipeline.
 */
class ShippingSurchargeService {
  calculate(cart: CartEntity): number {
    return (cart.items || []).reduce((sum, item) => {
      const extra = (item.variant as any)?.shipping_option_price_extra;
      return typeof extra === "number" && extra > 0
        ? sum + extra * (item.quantity || 1)
        : sum;
    }, 0);
  }

  apply(cart: CartEntity): number {
    const extraTotal = this.calculate(cart);
    const hasFreeShippingDiscount = (cart.discounts || []).some(
      (discount) => discount.rule?.type === "free_shipping",
    );

    for (const method of cart.shipping_methods || []) {
      const data = method.data || {};
      const currentExtra =
        typeof data.shipping_extra_total === "number"
          ? data.shipping_extra_total
          : 0;
      const priceWithoutExtra = method.price - currentExtra;
      const discountZeroedPrice =
        priceWithoutExtra <= 0 &&
        (hasFreeShippingDiscount || data.free_shipping === true);
      const optionAmount = (method as any).shipping_option?.amount;
      const basePrice =
        typeof data.base_price === "number"
          ? data.base_price
          : discountZeroedPrice && typeof optionAmount === "number"
            ? optionAmount
            : Math.max(priceWithoutExtra, 0);

      // A zero-priced shipping option (e.g. store pickup or a custom 0 price)
      // never carries the per-variant surcharge.
      const isZeroPricedOption = basePrice === 0;
      // A free shipping discount waives the option price, not the surcharge.
      const isFreeShipping = !isZeroPricedOption && priceWithoutExtra <= 0;

      method.price = isZeroPricedOption
        ? 0
        : (isFreeShipping ? 0 : basePrice) + extraTotal;
      method.data = {
        ...data,
        base_price: basePrice,
        shipping_extra_total: isZeroPricedOption ? 0 : extraTotal,
      };
    }

    return extraTotal;
  }
}

export default ShippingSurchargeService;
