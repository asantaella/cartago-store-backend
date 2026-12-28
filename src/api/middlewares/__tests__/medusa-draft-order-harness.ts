// @ts-nocheck -- test-only harness that subclasses Medusa services with in-memory stand-ins.
/**
 * Test harness for draft-order pricing specs.
 *
 * It wires Medusa v1.20's REAL totals pipeline (CartService.decorateTotals,
 * NewTotalsService, TotalsService, TaxCalculationStrategy, LineItemService
 * generate/generateLineItem, PricingService.calculateTaxes) and Cartago's real
 * SpanishTaxService as tax provider, with tax_inclusive_pricing enabled like
 * medusa-config.js. Only persistence is replaced by an in-memory store, so no
 * database or network is used.
 *
 * `createDraftOrder` replicates the relevant part of Medusa's native
 * DraftOrderService.create (items -> lineItemService.generate -> create) and then
 * runs Cartago's real create middleware over the response.
 */
import { FlagRouter } from "@medusajs/utils";
import CartService from "@medusajs/medusa/dist/services/cart";
import LineItemService from "@medusajs/medusa/dist/services/line-item";
import NewTotalsService from "@medusajs/medusa/dist/services/new-totals";
import TotalsService from "@medusajs/medusa/dist/services/totals";
import PricingService from "@medusajs/medusa/dist/services/pricing";
import TaxCalculationStrategy from "@medusajs/medusa/dist/strategies/tax-calculation";
import SpanishTaxService from "../../../services/spanish-tax";
import DraftOrderPricingService from "../../../services/draft-order-pricing";
import ShippingSurchargeService from "../../../services/shipping-surcharge";
import { applyDraftOrderSurchargeOnCreate } from "../draft-order-surcharge-on-create";
import { handleDraftOrderLineItemCreation } from "../draft-order-line-item-create";
import { POST as editLineItem } from "../../admin/cartago/draft-orders/[id]/line-items/[line_id]/route";

export const TAX_RATE = 21;

export type VariantSeed = {
  id: string;
  /** Catalog price WITH tax (region prices are tax-inclusive). */
  gross: number;
  /** Per-variant shipping surcharge (cents per unit). */
  shippingExtra?: number;
};

export type ShippingOptionSeed = { id: string; amount: number };

export type DiscountSeed = {
  id: string;
  type: "percentage" | "free_shipping";
  value?: number;
};

type Row = Record<string, any>;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null));

/** Replicates Medusa's calculatePriceTaxAmount for a tax-inclusive price. */
const includedTax = (gross: number): number =>
  Math.round((gross * (TAX_RATE / 100)) / (1 + TAX_RATE / 100));

export class DraftOrderWorld {
  readonly flags = new FlagRouter({ tax_inclusive_pricing: true });
  readonly spanishTax = new SpanishTaxService({} as any);
  readonly region = {
    id: "reg_1",
    currency_code: "eur",
    tax_rate: TAX_RATE,
    automatic_taxes: true,
    gift_cards_taxable: true,
    includes_tax: true,
    payment_providers: [{ id: "stripe" }],
  };

  private variants = new Map<string, VariantSeed>();
  private options = new Map<string, ShippingOptionSeed>();
  private discountSeeds = new Map<string, DiscountSeed>();
  private cart: Row = {
    id: "cart_1",
    region_id: "reg_1",
    metadata: {},
    discount_ids: [] as string[],
    shipping_address: { country_code: "ES", postal_code: "28001" },
  };
  private items: Row[] = [];
  private shippingMethods: Row[] = [];
  private paymentSessions: Row[] = [
    { id: "ps_1", provider_id: "stripe", amount: 0, cart_id: "cart_1" },
  ];
  private sequence = 0;

  readonly scope: { resolve: (name: string) => any };
  private readonly manager: any;
  private readonly lineItemService: any;
  private readonly cartService: any;

  constructor(seed: {
    variants: VariantSeed[];
    shippingOptions: ShippingOptionSeed[];
    discounts?: DiscountSeed[];
  }) {
    seed.variants.forEach((v) => this.variants.set(v.id, v));
    seed.shippingOptions.forEach((o) => this.options.set(o.id, o));
    (seed.discounts || []).forEach((d) => this.discountSeeds.set(d.id, d));

    this.manager = this.buildManager();
    const world = this;

    const taxProviderService: any = {
      withTransaction: () => taxProviderService,
      async getTaxLinesMap(items: Row[], context: Row) {
        const lines = await world.spanishTax.getTaxLines(
          items.map((item) => ({ item, rates: [] })) as any,
          (context.shipping_methods || []).map((sm: Row) => ({
            shipping_method: sm,
            rates: [],
          })) as any,
          context as any,
        );
        const lineItemsTaxLines: Row = {};
        const shippingMethodsTaxLines: Row = {};
        for (const line of lines as Row[]) {
          if (line.item_id) {
            (lineItemsTaxLines[line.item_id] ||= []).push({
              ...line,
              id: `tl_${line.item_id}`,
            });
          } else {
            (shippingMethodsTaxLines[line.shipping_method_id] ||= []).push({
              ...line,
              id: `tl_${line.shipping_method_id}`,
            });
          }
        }
        return { lineItemsTaxLines, shippingMethodsTaxLines };
      },
    };

    const taxCalculationStrategy = new TaxCalculationStrategy({
      featureFlagRouter: this.flags,
    } as any);
    const container: Row = {
      manager: this.manager,
      taxProviderService,
      taxCalculationStrategy,
      featureFlagRouter: this.flags,
    };
    container.newTotalsService = new NewTotalsService(container as any);
    container.totalsService = new TotalsService(container as any);

    const pricingService: any = {
      withTransaction: () => pricingService,
      async getProductVariantsPricing(
        data: { variantId: string; quantity?: number }[],
      ) {
        const result: Row = {};
        for (const { variantId } of data) {
          const variant = world.variants.get(variantId);
          if (!variant) continue;
          const base: Row = {
            prices: [],
            original_price: variant.gross,
            calculated_price: variant.gross,
            calculated_price_type: "default",
            original_price_includes_tax: true,
            calculated_price_includes_tax: true,
          };
          const taxes = PricingService.prototype.calculateTaxes.call(
            { featureFlagRouter: world.flags },
            base as any,
            [{ rate: TAX_RATE }] as any,
          );
          result[variantId] = { ...base, ...taxes };
        }
        return result;
      },
    };
    this.pricingService = pricingService;

    const lineItemRepository = {
      create: (raw: Row) => ({ ...raw }),
    };
    this.lineItemService = new (class extends LineItemService {
      async create(data: Row | Row[]) {
        return world.insertItems(Array.isArray(data) ? data : [data]);
      }
      async update(id: string, data: Row) {
        return world.updateItem(id, data);
      }
    })({
      ...container,
      lineItemRepository,
      pricingService,
      productVariantService: {
        list: async (q: { id: string[] }) =>
          q.id
            .filter((id) => world.variants.has(id))
            .map((id) => world.variantEntity(id)),
      },
    } as any);
    // generate() runs inside atomicPhase_, which needs a manager-like object
    (this.lineItemService as any).transactionManager_ = this.manager;
    this.lineItemService.withTransaction = () => this.lineItemService;

    this.cartService = new (class extends CartService {
      async retrieveWithTotals() {
        const cart = world.loadCart();
        await this.decorateTotals(cart, { force_taxes: true } as any);
        return cart;
      }
      async setPaymentSessions(cart: Row) {
        // Like PaymentProviderService.updateSession, this persists the amount
        // through its own repository and leaves the sessions loaded in memory
        // (cart.payment_sessions) untouched.
        for (const session of cart.payment_sessions || []) {
          const stored = world.paymentSessions.find((s) => s.id === session.id);
          if (stored) stored.amount = cart.total;
        }
      }
      async refreshAdjustments_() {
        world.refreshAdjustments();
      }
      async updateLineItem(_cartId: string, lineId: string, update: Row) {
        // Medusa's native updateLineItem deletes the cart shipping methods first.
        world.shippingMethods = [];
        const { should_calculate_prices, ...lineUpdate } = update;
        void should_calculate_prices;
        world.updateItem(lineId, lineUpdate);
        world.refreshAdjustments();
      }
    })({
      ...container,
      lineItemService: this.lineItemService,
    } as any);
    (this.cartService as any).transactionManager_ = this.manager;
    this.cartService.withTransaction = () => this.cartService;

    this.scope = {
      resolve: (name: string) => {
        switch (name) {
          case "manager":
            return this.manager;
          case "draftOrderService":
            return {
              withTransaction: () => ({
                retrieve: async () => ({
                  id: "draft_1",
                  cart_id: "cart_1",
                  status: "open",
                  cart: this.loadCart(),
                }),
              }),
            };
          case "lineItemService":
            return this.lineItemService;
          case "cartService":
            return this.cartService;
          case "pricingService":
            return this.pricingService;
          case "draftOrderPricingService":
            return new DraftOrderPricingService({} as any);
          case "shippingSurchargeService":
            return new ShippingSurchargeService();
          case "spanishTaxService":
            return this.spanishTax;
          default:
            throw new Error(`Unexpected dependency: ${name}`);
        }
      },
    };
  }

  readonly pricingService: any;

  // ---------------------------------------------------------------- state --

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}_${this.sequence}`;
  }

  private variantEntity(id: string): Row {
    const v = this.variants.get(id)!;
    return {
      id,
      title: `Variant ${id}`,
      product_id: `prod_${id}`,
      product: {
        title: `Product ${id}`,
        thumbnail: null,
        discountable: true,
        is_giftcard: false,
      },
      shipping_option_price_extra: v.shippingExtra ?? 0,
    };
  }

  insertItems(rows: Row[]): Row[] {
    return rows.map((row) => {
      const { variant, ...rest } = row;
      void variant;
      const stored = { id: this.nextId("item"), tax_lines: [], ...clone(rest) };
      this.items.push(stored);
      this.refreshAdjustments();
      return clone(stored);
    });
  }

  updateItem(id: string, data: Row): Row {
    const item = this.items.find((i) => i.id === id);
    if (!item) throw new Error(`item ${id} not found`);
    const { metadata, ...rest } = data;
    if (metadata) item.metadata = { ...(item.metadata || {}), ...clone(metadata) };
    Object.assign(item, clone(rest));
    // Like LineItemService.update: stored adjustments are NOT recalculated.
    return clone(item);
  }

  /** Percentage discounts create one adjustment per line (like Medusa). */
  refreshAdjustments(): void {
    for (const item of this.items) {
      item.adjustments = [];
      for (const id of this.cart.discount_ids as string[]) {
        const seed = this.discountSeeds.get(id)!;
        if (seed.type !== "percentage" || item.allow_discounts === false) continue;
        // DiscountService.calculateDiscountForLineItem: percentage discounts use
        // the tax-exclusive subtotal for lines that include tax.
        const base = item.includes_tax
          ? (item.unit_price * item.quantity) / (1 + TAX_RATE / 100)
          : item.unit_price * item.quantity;
        item.adjustments.push({
          id: `adj_${item.id}`,
          item_id: item.id,
          discount_id: id,
          description: "discount",
          amount: Math.round((base / 100) * seed.value!),
        });
      }
    }
  }

  private shippingOptionEntity(id: string): Row {
    return { ...this.options.get(id)!, includes_tax: true };
  }

  loadCart(): Row {
    const discounts = (this.cart.discount_ids as string[]).map((id) => {
      const seed = this.discountSeeds.get(id)!;
      return { id, rule: { type: seed.type, value: seed.value } };
    });
    return {
      ...clone(this.cart),
      region: clone(this.region),
      discounts,
      gift_cards: [],
      items: this.items.map((item) => ({
        ...clone(item),
        variant: item.variant_id ? this.variantEntity(item.variant_id) : null,
      })),
      shipping_methods: this.shippingMethods.map((sm) => ({
        ...clone(sm),
        shipping_option: this.shippingOptionEntity(sm.shipping_option_id),
      })),
      payment_sessions: clone(this.paymentSessions),
    };
  }

  private buildManager(): any {
    const world = this;
    const manager: any = {
      transaction: async (fn: any) => fn(manager),
      withRepository: (repo: any) => repo,
      getRepository: (name: string) => {
        switch (name) {
          case "Cart":
            return {
              findOne: async () => world.loadCart(),
              // Cart.items / Cart.shipping_methods are not persisted by a Cart save.
              save: async (cart: Row) => {
                world.cart.metadata = clone(cart.metadata);
                // Cart.payment_sessions is a cascading relation: sessions still
                // loaded in memory overwrite what setPaymentSessions stored.
                for (const session of cart.payment_sessions || []) {
                  const stored = world.paymentSessions.find((s) => s.id === session.id);
                  if (stored) Object.assign(stored, clone(session));
                }
                return cart;
              },
            };
          case "PaymentSession":
            return {
              find: async (options: any) =>
                clone(
                  world.paymentSessions.filter(
                    (s) => !options?.where?.cart_id || s.cart_id === options.where.cart_id,
                  ),
                ),
            };
          case "ShippingMethod":
            return {
              create: (rows: Row[]) =>
                rows.map((r) => ({ id: r.id ?? world.nextId("sm"), ...clone(r) })),
              save: async (rows: Row | Row[]) => {
                for (const row of Array.isArray(rows) ? rows : [rows]) {
                  const stored = world.shippingMethods.find((s) => s.id === row.id);
                  const persisted = {
                    id: row.id,
                    cart_id: row.cart_id ?? world.cart.id,
                    shipping_option_id: row.shipping_option_id,
                    price: row.price,
                    includes_tax: row.includes_tax,
                    data: clone(row.data ?? {}),
                  };
                  if (stored) Object.assign(stored, persisted);
                  else world.shippingMethods.push(persisted);
                }
                return rows;
              },
            };
          case "LineItem":
            return {
              save: async (rows: Row | Row[]) => {
                for (const row of Array.isArray(rows) ? rows : [rows]) {
                  world.updateItem(row.id, row);
                }
                return rows;
              },
              update: async (id: string, data: Row) => world.updateItem(id, data),
            };
          default:
            return { remove: async () => undefined, save: async () => undefined };
        }
      },
    };
    return manager;
  }

  // -------------------------------------------------------------- actions --

  /** Sets the shipping address postal code (28001 standard, 35001 Canarias...). */
  setPostalCode(postalCode: string): void {
    this.cart.shipping_address = { country_code: "ES", postal_code: postalCode };
  }

  addDiscount(id: string): void {
    this.cart.discount_ids.push(id);
    this.refreshAdjustments();
  }

  /**
   * Price the admin UI (orders/new, extractUnitPrice(..., false)) sends for a
   * variant: catalog price minus the tax included in it.
   */
  async adminUnitPrice(variantId: string): Promise<number> {
    const pricing = (
      await this.pricingService.getProductVariantsPricing([{ variantId }])
    )[variantId];
    return pricing.original_price - pricing.original_tax;
  }

  private async run(
    handler: (req: any, res: any, next: any) => Promise<void>,
    req: Row,
  ): Promise<{ status: number; body: any; error?: unknown }> {
    let status = 200;
    let resolveBody!: (body: any) => void;
    const bodyPromise = new Promise<any>((r) => (resolveBody = r));
    const res: any = {
      status: (code: number) => {
        status = code;
        return res;
      },
      json: (body: any) => {
        resolveBody(body);
        return res;
      },
    };
    let error: unknown;
    const next = (e?: unknown) => {
      error = e;
      resolveBody(undefined);
    };
    await handler({ scope: this.scope, ...req }, res, next);
    const body = await bodyPromise;
    if (error) throw error;
    return { status, body };
  }

  /** Native DraftOrderService.create replica + Cartago's create middleware. */
  async createDraftOrder(input: {
    items: { variant_id?: string; quantity: number; unit_price?: number; title?: string }[];
    shippingOptionId: string;
    postalCode?: string;
  }): Promise<Row> {
    if (input.postalCode) this.setPostalCode(input.postalCode);

    const req: Row = { body: {}, params: {} };
    let resolveBody!: (body: any) => void;
    const hooked = new Promise<any>((resolve) => (resolveBody = resolve));
    const res: any = {
      status: () => res,
      json: (body: any) => {
        resolveBody(body);
        return res;
      },
    };
    await applyDraftOrderSurchargeOnCreate(
      { scope: this.scope, ...req } as any,
      res,
      () => undefined,
    );
    const jsonHook = res.json;

    // --- native DraftOrderService.create ---
    const option = this.options.get(input.shippingOptionId)!;
    this.shippingMethods.push({
      id: this.nextId("sm"),
      cart_id: this.cart.id,
      shipping_option_id: option.id,
      price: option.amount,
      includes_tax: true,
      data: {},
    });
    const toGenerate = input.items
      .filter((i) => i.variant_id)
      .map((i) => ({
        variantId: i.variant_id,
        quantity: i.quantity,
        unit_price: i.unit_price,
        metadata: undefined,
      }));
    if (toGenerate.length) {
      const generated = await this.lineItemService.generate(toGenerate, {
        region_id: this.region.id,
      });
      this.insertItems(generated.map((l: Row) => ({ ...l, cart_id: this.cart.id })));
    }
    for (const custom of input.items.filter((i) => !i.variant_id)) {
      this.insertItems([
        {
          cart_id: this.cart.id,
          has_shipping: true,
          title: custom.title || "Custom item",
          allow_discounts: false,
          unit_price: custom.unit_price ?? 0,
          quantity: custom.quantity,
        },
      ]);
    }
    // --- end native ---

    jsonHook({ draft_order: { id: "draft_1", cart_id: this.cart.id } });
    return (await hooked).draft_order;
  }

  /** POST /admin/draft-orders/:id/line-items */
  async addLineItem(body: Row): Promise<Row> {
    const { body: out } = await this.run(handleDraftOrderLineItemCreation as any, {
      params: { id: "draft_1" },
      body,
    });
    return out.draft_order;
  }

  /** POST /admin/draft-orders/:id/line-items/:line_id */
  async updateLineItem(lineId: string, body: Row): Promise<Row> {
    const { body: out } = await this.run(
      async (req, res) => editLineItem(req, res),
      { params: { id: "draft_1", line_id: lineId }, body },
    );
    return out.draft_order;
  }

  /** Fresh read: persisted rows + Medusa's native totals (what a GET returns). */
  async reread(): Promise<Row> {
    return this.cartService.retrieveWithTotals();
  }

  persistedItems(): Row[] {
    return clone(this.items);
  }

  persistedShippingMethods(): Row[] {
    return clone(this.shippingMethods);
  }

  persistedPaymentAmount(): number {
    return this.paymentSessions[0].amount;
  }

  persistedCartMetadata(): Row {
    return clone(this.cart.metadata);
  }
}

export { includedTax };
