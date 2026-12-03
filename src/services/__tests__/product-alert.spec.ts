jest.mock("../product-alert-stock-email-notification", () => ({
  __esModule: true,
  default: jest.fn(),
}));

import ProductAlertService from "../product-alert";

const buildService = (query: jest.Mock) =>
  new ProductAlertService({
    manager: { query },
    productAlertSubscriptionRepository: {},
    productVariantService: {},
    productService: {},
  });

describe("ProductAlertService active subscriptions", () => {
  it("lists variants with pending or notified subscriptions and casts numeric columns", async () => {
    const lastSubscribedAt = new Date("2026-11-20T10:00:00Z");
    const query = jest
      .fn()
      .mockResolvedValueOnce([
      {
        variant_id: "variant_1",
        variant_title: "Red / L",
        sku: "SKU-1",
        inventory_quantity: "0",
        product_id: "prod_1",
        product_title: "Bumper",
        thumbnail: null,
        pending_count: "3",
        notified_count: "2",
        last_subscribed_at: lastSubscribedAt,
      },
      {
        variant_id: "variant_deleted",
        variant_title: null,
        sku: null,
        inventory_quantity: null,
        product_id: null,
        product_title: null,
        thumbnail: null,
        pending_count: "0",
        notified_count: "1",
        last_subscribed_at: lastSubscribedAt,
      },
    ])
      .mockResolvedValueOnce([{ count: "2" }]);

    const { variants, count } = await buildService(
      query,
    ).listVariantsWithActiveSubscriptions({ limit: 20, offset: 0 });

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("LIMIT $3 OFFSET $4"),
      ["pending", "notified", 20, 0],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("COUNT(DISTINCT s.variant_id)"),
      ["pending", "notified"],
    );
    expect(count).toBe(2);
    expect(variants).toEqual([
      expect.objectContaining({
        variant_id: "variant_1",
        inventory_quantity: 0,
        in_stock: false,
        pending_count: 3,
        notified_count: 2,
      }),
      expect.objectContaining({
        variant_id: "variant_deleted",
        inventory_quantity: null,
        in_stock: false,
        pending_count: 0,
        notified_count: 1,
      }),
    ]);
  });

  it("lists pending and notified subscribers of a variant", async () => {
    const subscriber = {
      id: "pas_1",
      email: "jane@example.com",
      created_at: new Date("2026-11-20T10:00:00Z"),
      customer_id: "cus_1",
      first_name: "Jane",
      last_name: "Doe",
      status: "notified",
      notified_at: new Date("2026-11-21T10:00:00Z"),
    };
    const query = jest.fn().mockResolvedValue([subscriber]);

    const result = await buildService(query).listActiveSubscribers("variant_1");

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("WHERE s.variant_id = $1"),
      ["variant_1", "pending", "notified"],
    );
    // One customer per subscriber: the lateral join is limited to one row.
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("LEFT JOIN LATERAL"),
      expect.anything(),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("LIMIT 1"),
      expect.anything(),
    );
    expect(result).toEqual([subscriber]);
  });

  it("joins at most one customer per subscription, preferring a registered account over a guest", async () => {
    const query = jest.fn().mockResolvedValue([]);

    await buildService(query).listActiveSubscribers("variant_1");

    const [sql] = query.mock.calls[0];
    expect(sql).toMatch(/ORDER BY\s+cu\.has_account DESC/);
  });
});

describe("ProductAlertService.notifySubscriber", () => {
  const buildNotifyService = ({
    subscription,
    inventoryQuantity = 5,
    sendEmailCustomer = jest.fn().mockResolvedValue(undefined),
  }: {
    subscription: Record<string, unknown> | null;
    inventoryQuantity?: number;
    sendEmailCustomer?: jest.Mock;
  }) => {
    const repo = {
      findOne: jest.fn().mockResolvedValue(subscription),
      save: jest.fn(async (s) => s),
    };
    const manager: any = {
      withRepository: jest.fn(() => repo),
    };
    manager.transaction = jest.fn((...args: any[]) =>
      args[args.length - 1](manager),
    );

    const variant = {
      id: "variant_1",
      product_id: "prod_1",
      inventory_quantity: inventoryQuantity,
    };
    const product = { id: "prod_1", handle: "bumper" };

    const service = new ProductAlertService({
      manager,
      productAlertSubscriptionRepository: {},
      productVariantService: { retrieve: jest.fn().mockResolvedValue(variant) },
      productService: { retrieve: jest.fn().mockResolvedValue(product) },
    });
    (service as any).notifier = { sendEmailCustomer };

    return { service, repo, sendEmailCustomer, variant, product };
  };

  const pending = () => ({
    id: "pas_1",
    email: "jane@example.com",
    variant_id: "variant_1",
    status: "pending",
    notified_at: null,
  });

  it("sends the email and marks a pending subscription of an in-stock variant as notified", async () => {
    const subscription = pending();
    const { service, repo, sendEmailCustomer, variant, product } =
      buildNotifyService({ subscription });

    const result = await service.notifySubscriber("pas_1");

    expect(repo.findOne).toHaveBeenCalledWith(
      { where: { id: "pas_1" }, lock: { mode: "pessimistic_write" } },
    );
    expect(sendEmailCustomer).toHaveBeenCalledWith(subscription, variant, product);
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("notified");
    expect(result.notified_at).toBeInstanceOf(Date);
  });

  it("saves the notified state before sending the email, so a failed send rolls it back", async () => {
    const subscription = pending();
    const { service, repo, sendEmailCustomer } = buildNotifyService({
      subscription,
      sendEmailCustomer: jest.fn().mockRejectedValue(new Error("brevo down")),
    });

    await expect(service.notifySubscriber("pas_1")).rejects.toThrow(
      "brevo down",
    );
    expect(repo.save.mock.invocationCallOrder[0]).toBeLessThan(
      sendEmailCustomer.mock.invocationCallOrder[0],
    );
  });

  it("rejects when the variant has no stock", async () => {
    const { service, sendEmailCustomer } = buildNotifyService({
      subscription: pending(),
      inventoryQuantity: 0,
    });

    await expect(service.notifySubscriber("pas_1")).rejects.toMatchObject({
      type: "not_allowed",
    });
    expect(sendEmailCustomer).not.toHaveBeenCalled();
  });

  it("rejects when the subscription is not pending", async () => {
    const { service, sendEmailCustomer } = buildNotifyService({
      subscription: { ...pending(), status: "notified" },
    });

    await expect(service.notifySubscriber("pas_1")).rejects.toMatchObject({
      type: "not_allowed",
    });
    expect(sendEmailCustomer).not.toHaveBeenCalled();
  });

  it("rejects when the subscription does not exist", async () => {
    const { service } = buildNotifyService({ subscription: null });

    await expect(service.notifySubscriber("pas_x")).rejects.toMatchObject({
      type: "not_found",
    });
  });
});

describe("ProductAlertService.cancelSubscription", () => {
  const buildDeleteService = (subscription: Record<string, unknown> | null) => {
    const repo = {
      findOne: jest.fn().mockResolvedValue(subscription),
      save: jest.fn(async (s) => s),
    };
    const manager: any = {
      withRepository: jest.fn(() => repo),
    };
    manager.transaction = jest.fn((...args: any[]) =>
      args[args.length - 1](manager),
    );

    const service = new ProductAlertService({
      manager,
      productAlertSubscriptionRepository: {},
      productVariantService: { retrieve: jest.fn() },
      productService: { retrieve: jest.fn() },
    });

    return { service, repo };
  };

  it("cancels a pending subscription so it leaves the active lists", async () => {
    const { service, repo } = buildDeleteService({
      id: "pas_1",
      status: "pending",
    });

    const result = await service.cancelSubscription("pas_1");

    expect(repo.findOne).toHaveBeenCalledWith(
      { where: { id: "pas_1" }, lock: { mode: "pessimistic_write" } },
    );
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("cancelled");
  });

  it("rejects when the subscription is not pending", async () => {
    const { service, repo } = buildDeleteService({
      id: "pas_1",
      status: "notified",
    });

    await expect(service.cancelSubscription("pas_1")).rejects.toMatchObject({
      type: "not_allowed",
    });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it("rejects when the subscription does not exist", async () => {
    const { service } = buildDeleteService(null);

    await expect(service.cancelSubscription("pas_x")).rejects.toMatchObject({
      type: "not_found",
    });
  });
});
