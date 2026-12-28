import {
  applyExplicitLineItemPrice,
  type LineItemEntity,
} from "./cart-pricing-helpers";

/**
 * Catalog prices are stored WITH tax (region prices include tax). The admin UI
 * sends the variant price WITHOUT tax (`price - tax`) as `unit_price`, and
 * Medusa v1 stores any explicit `unit_price` as `includes_tax = false`. Medusa
 * then adds the tax again and rounds, so the total drifts by +-1 cent
 * (1000 -> 826 -> 999).
 *
 * When the received price is exactly the tax-exclusive form of the variant's
 * catalog price, the line is stored as the catalog price itself: the gross
 * price with `includes_tax = true`, as Medusa does when no `unit_price` is sent.
 * Totals are never adjusted after the fact.
 *
 * Tax-exempt destinations (Canarias, Ceuta, Melilla) are left untouched: there
 * the tax-exclusive price is the price to charge, and it already is one.
 */

export type CatalogPrice = {
  /** Catalog price with tax included. */
  gross: number;
  /** Same price without tax, computed by Medusa (`original_price - original_tax`). */
  net: number;
};

type PricingServiceLike = {
  getProductVariantsPricing: (
    data: { variantId: string; quantity?: number }[],
    context: { region_id?: string },
  ) => Promise<Record<string, Record<string, unknown>>>;
};

type PricedLine = LineItemEntity & {
  variant_id?: string | null;
  includes_tax?: boolean | null;
};

/**
 * Returns the tax-inclusive catalog price of a variant and its tax-exclusive
 * form, or null when the catalog price is not tax-inclusive (or has no tax).
 * Uses Medusa's own pricing result, so the real tax rate and rounding apply.
 */
export async function getCatalogPrice(
  pricingService: PricingServiceLike | undefined,
  variantId: string,
  regionId: string | undefined,
): Promise<CatalogPrice | null> {
  if (!pricingService || !regionId) return null;

  const pricing = (
    await pricingService.getProductVariantsPricing([{ variantId }], {
      region_id: regionId,
    })
  )?.[variantId];
  if (!pricing || pricing.original_price_includes_tax !== true) return null;

  const gross = pricing.original_price;
  const tax = pricing.original_tax;
  if (!Number.isInteger(gross) || !Number.isInteger(tax)) return null;

  const net = (gross as number) - (tax as number);
  return net === gross ? null : { gross: gross as number, net };
}

/** True when `unitPrice` is the tax-exclusive form of the catalog price. */
export function isCatalogNetPrice(
  unitPrice: number,
  catalog: CatalogPrice | null,
): catalog is CatalogPrice {
  return catalog !== null && unitPrice === catalog.net;
}

/**
 * Stores the line as the catalog price: gross unit price, tax included, with
 * price metadata that matches (original = gross, adjusted = tax-exclusive).
 */
export function applyCatalogGrossPrice(
  line: PricedLine,
  catalog: CatalogPrice,
): void {
  line.unit_price = catalog.gross;
  line.includes_tax = true;
  line.metadata = {
    ...line.metadata,
    original_unit_price: catalog.gross,
    adjusted_unit_price: catalog.net,
  };
}

/**
 * Applies an explicit `unit_price` to a freshly generated line: the catalog
 * price when it is the tax-exclusive catalog price, a manual price otherwise.
 */
export async function applyRequestedUnitPrice(
  line: PricedLine,
  unitPrice: number,
  pricingService: PricingServiceLike | undefined,
  regionId: string | undefined,
  taxExempt = false,
): Promise<void> {
  const catalog =
    line.variant_id && !taxExempt
      ? await getCatalogPrice(pricingService, line.variant_id, regionId)
      : null;

  if (isCatalogNetPrice(unitPrice, catalog)) {
    applyCatalogGrossPrice(line, catalog);
  } else {
    applyExplicitLineItemPrice(line, unitPrice);
  }
}

type LineItemServiceLike = {
  update: (id: string, data: Record<string, unknown>) => Promise<unknown>;
};

/**
 * Converts the lines of a just-created draft order whose price is the
 * tax-exclusive catalog price. Mutates and persists the matching lines only.
 * Returns true when any line changed: discount adjustments stored for the
 * old price are then stale and the caller must refresh them.
 */
export async function restoreCatalogGrossPrices(
  items: (PricedLine & { id: string })[],
  regionId: string | undefined,
  taxExempt: boolean,
  services: {
    pricingService: PricingServiceLike;
    lineItemService: LineItemServiceLike;
  },
): Promise<boolean> {
  if (taxExempt) return false;

  let changed = false;
  for (const item of items) {
    if (!item.variant_id || item.includes_tax === true) continue;

    const catalog = await getCatalogPrice(
      services.pricingService,
      item.variant_id,
      regionId,
    );
    if (!isCatalogNetPrice(item.unit_price, catalog)) continue;

    applyCatalogGrossPrice(item, catalog);
    await services.lineItemService.update(item.id, {
      unit_price: item.unit_price,
      includes_tax: true,
      metadata: item.metadata,
    });
    changed = true;
  }
  return changed;
}
