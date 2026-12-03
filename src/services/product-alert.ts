import {
  TransactionBaseService,
  ProductVariantService,
  ProductService,
} from "@medusajs/medusa";
import { generateEntityId, MedusaError } from "@medusajs/utils";
import {
  ProductAlertSubscription,
  ProductAlertStatus,
} from "../models/product-alert-subscription";

const ProductAlertStockEmailNotification =
  require("./product-alert-stock-email-notification").default;

type ProductAlertSubscriptionRepository =
  typeof import("../repositories/product-alert-subscription").default;

export interface ActiveSubscriptionVariant {
  variant_id: string;
  variant_title: string | null;
  sku: string | null;
  barcode: string | null;
  inventory_quantity: number | null;
  in_stock: boolean;
  product_id: string | null;
  product_title: string | null;
  thumbnail: string | null;
  pending_count: number;
  notified_count: number;
  last_subscribed_at: Date;
}

/**
 * The single stock rule for product alerts: a variant with no units, or an
 * unknown count (null), is out of stock. The admin UI reads the result as
 * `in_stock` from the listing, so it never repeats this rule.
 */
export const isOutOfStockQuantity = (quantity: number | null): boolean =>
  (quantity ?? 0) <= 0;

export interface ActiveSubscriber {
  id: string;
  email: string;
  created_at: Date;
  status: ProductAlertStatus;
  notified_at: Date | null;
  customer_id: string | null;
  first_name: string | null;
  last_name: string | null;
}

interface SubscribeResult {
  success: boolean;
  message: string;
  subscription?: ProductAlertSubscription;
}

// Validation class
class ProductAlertValidator {
  private productVariantService: ProductVariantService;
  private productService: ProductService;

  constructor(
    productVariantService: ProductVariantService,
    productService: ProductService,
  ) {
    this.productVariantService = productVariantService;
    this.productService = productService;
  }

  validateEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  }

  async validateVariant(
    variantId: string,
  ): Promise<{ variant: any; product: any } | null> {
    try {
      const variant = await this.productVariantService.retrieve(variantId, {
        relations: ["product", "prices"],
      });
      const product = await this.productService.retrieve(variant.product_id, {
        relations: ["images", "variants", "variants.prices"],
      });
      return { variant, product };
    } catch (error) {
      return null;
    }
  }

  isOutOfStock(variant: any): boolean {
    return isOutOfStockQuantity(variant.inventory_quantity);
  }
}

// Repository Management class
class ProductAlertRepositoryManager {
  private repository: ProductAlertSubscriptionRepository;

  constructor(repository: ProductAlertSubscriptionRepository) {
    this.repository = repository;
  }

  async findOne(
    where: any,
    options: { lock?: { mode: "pessimistic_write" } } = {},
  ): Promise<ProductAlertSubscription | null> {
    return this.repository.findOne({ where, ...options });
  }

  async find(where: any, order?: any): Promise<ProductAlertSubscription[]> {
    return this.repository.find({ where, order });
  }

  async save(
    subscription: ProductAlertSubscription,
  ): Promise<ProductAlertSubscription> {
    return this.repository.save(subscription);
  }

  async count(where: any): Promise<number> {
    return this.repository.count({ where });
  }

  create(data: Partial<ProductAlertSubscription>): ProductAlertSubscription {
    return this.repository.create(data);
  }
}

class ProductAlertService extends TransactionBaseService {
  protected productAlertSubscriptionRepository_: ProductAlertSubscriptionRepository;
  protected productVariantService_: ProductVariantService;
  protected productService_: ProductService;

  private validator: ProductAlertValidator;
  private notifier;
  private repoManager: ProductAlertRepositoryManager;

  constructor(container) {
    super(container);
    this.productAlertSubscriptionRepository_ =
      container.productAlertSubscriptionRepository;
    this.productVariantService_ = container.productVariantService;
    this.productService_ = container.productService;
    this.validator = new ProductAlertValidator(
      this.productVariantService_,
      this.productService_,
    );
    // Initialize notifier to ensure email notifications can be sent
    this.notifier = new ProductAlertStockEmailNotification();
    this.repoManager = new ProductAlertRepositoryManager(
      this.productAlertSubscriptionRepository_,
    );
  }

  /**
   * Subscribe an email to receive notifications when a variant is back in stock
   */
  async subscribe(email: string, variantId: string): Promise<SubscribeResult> {
    return this.atomicPhase_(async (manager) => {
      const repo = manager.withRepository(
        this.productAlertSubscriptionRepository_,
      );
      this.repoManager = new ProductAlertRepositoryManager(repo);

      // Validate email
      if (!this.validator.validateEmail(email)) {
        return {
          success: false,
          message: "Formato de email inválido",
        };
      }

      // Validate variant
      const variantProduct = await this.validator.validateVariant(variantId);
      if (!variantProduct) {
        return {
          success: false,
          message: "Variante de producto no encontrada",
        };
      }
      const { variant, product } = variantProduct;

      // Check existing subscription
      const existingSubscription = await this.repoManager.findOne({
        email: email.toLowerCase(),
        variant_id: variantId,
      });

      if (existingSubscription?.status === ProductAlertStatus.PENDING) {
        return {
          success: true,
          message: "Ya estás suscrito a este producto",
          subscription: existingSubscription,
        };
      }

      // Check stock
      if (!this.validator.isOutOfStock(variant)) {
        return {
          success: false,
          message: "Este producto está disponible actualmente",
        };
      }

      // Reactivate if exists
      if (existingSubscription) {
        existingSubscription.status = ProductAlertStatus.PENDING;
        existingSubscription.notified_at = null;
        const reactivatedSubscription =
          await this.repoManager.save(existingSubscription);

        console.log(
          `[ProductAlertService] Reactivated subscription ${reactivatedSubscription.id} for ${email} on variant ${variantId}`,
        );

        // Send admin notification asynchronously, don't wait for it
        this.notifier.sendSubscriptionAdminNotification(
          email,
          variant,
          product,
          variantId,
          false,
        );

        return {
          success: true,
          message:
            "Suscripción reactivada. Te notificaremos cuando esté disponible.",
          subscription: reactivatedSubscription,
        };
      }

      // Brevo operations
      /*   const contactResult = await this.brevoOps.ensureContact(email.toLowerCase());
      const contactId = contactResult?.data?.contactId;
      if (!contactResult.success) {
        console.error(
          `[ProductAlertService] Failed to ensure contact in Brevo:`,
          contactResult.error
        );
      }

      const syncResult = await this.brevoOps.syncVariant(variant, product);
      if (!syncResult.success) {
        console.error(
          `[ProductAlertService] Failed to sync variant to Brevo:`,
          syncResult.error
        );
      }

      const alertResult = await this.brevoOps.createProductAlert(email.toLowerCase(), variantId, contactId);
      if (!alertResult.success) {
        console.error(
          `[ProductAlertService] Failed to create product alert in Brevo:`,
          alertResult.error
        );

        if (alertResult.error && String(alertResult.error).includes("403")) {
          try {
            console.log(
              `[ProductAlertService] Retrying product alert creation using parent product id ${product.id}`
            );
            const retry = await this.brevoOps.createProductAlertForProduct(email.toLowerCase(), product.id);
            if (!retry.success) {
              console.error(
                `[ProductAlertService] Retry failed for parent product ${product.id}:`,
                retry.error
              );
            } else {
              console.log(
                `[ProductAlertService] Product alert created for parent product ${product.id}`
              );
            }
          } catch (err) {
            console.error(
              `[ProductAlertService] Error retrying product alert for parent product ${product.id}:`,
              err
            );
          }
        }
      } */

      // Create subscription
      const subscription = this.repoManager.create({
        id: generateEntityId("", "pas"),
        email: email.toLowerCase(),
        variant_id: variantId,
        status: ProductAlertStatus.PENDING,
        notified_at: null,
      });

      const savedSubscription = await this.repoManager.save(subscription);

      console.log(
        `[ProductAlertService] Created subscription ${savedSubscription.id} for ${email} on variant ${variantId}`,
      );

      // Send admin notification asynchronously, don't wait for it
      this.notifier.sendSubscriptionAdminNotification(
        email,
        variant,
        product,
        variantId,
        true,
      );

      return {
        success: true,
        message: "Suscripción creada. Te notificaremos cuando esté disponible.",
        subscription: savedSubscription,
      };
    });
  }

  /**
   * Unsubscribe an email from a variant notification
   */
  async unsubscribe(
    email: string,
    variantId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.atomicPhase_(async (manager) => {
      const repo = manager.withRepository(
        this.productAlertSubscriptionRepository_,
      );
      this.repoManager = new ProductAlertRepositoryManager(repo);

      const subscription = await this.repoManager.findOne({
        email: email.toLowerCase(),
        variant_id: variantId,
        status: ProductAlertStatus.PENDING,
      });

      if (!subscription) {
        return {
          success: false,
          message: "No se encontró una suscripción activa",
        };
      }

      subscription.status = ProductAlertStatus.CANCELLED;
      await this.repoManager.save(subscription);

      console.log(
        `[ProductAlertService] Cancelled subscription ${subscription.id}`,
      );

      return {
        success: true,
        message: "Suscripción cancelada correctamente",
      };
    });
  }

  /**
   * Process back in stock notification for a variant
   */
  async processBackInStock(variantId: string): Promise<void> {
    // 1. Read pending subscriptions and the variant inside a transaction.
    //    Nothing is marked yet: a subscription only becomes "notified" once its
    //    email has been accepted by the provider.
    const plan = await this.atomicPhase_(async (manager) => {
      const repo = manager.withRepository(
        this.productAlertSubscriptionRepository_,
      );
      this.repoManager = new ProductAlertRepositoryManager(repo);

      const pendingSubscriptions = await this.repoManager.find({
        variant_id: variantId,
        status: ProductAlertStatus.PENDING,
      });

      if (pendingSubscriptions.length === 0) {
        console.log(
          `[ProductAlertService] No pending subscriptions for variant ${variantId}`,
        );
        return null;
      }

      const variantProduct = await this.validator.validateVariant(variantId);
      if (!variantProduct) {
        console.error(
          `[ProductAlertService] Failed to retrieve variant ${variantId}; ${pendingSubscriptions.length} subscriptions stay pending`,
        );
        return null;
      }

      return {
        pendingSubscriptions,
        variant: variantProduct.variant,
        product: variantProduct.product,
      };
    });

    if (!plan) {
      return;
    }

    const { pendingSubscriptions, variant, product } = plan;

    // 2. Send emails outside the transaction so no DB transaction stays open
    //    during network calls. Failed sends keep their PENDING status and are
    //    retried on the next restock event.
    let sentIds: string[];
    try {
      ({ sentIds } = await this.notifier.sendBackInStockNotifications(
        pendingSubscriptions,
        variant,
        product,
        variantId,
      ));
    } catch (error) {
      console.error(
        `[ProductAlertService] Back-in-stock notifications failed for variant ${variantId}; all subscriptions stay pending`,
        error,
      );
      return;
    }

    if (sentIds.length === 0) {
      return;
    }

    // 3. Mark only the subscriptions whose email was accepted.
    const sentSet = new Set(sentIds);
    const sentSubscriptions = pendingSubscriptions.filter((subscription) =>
      sentSet.has(subscription.id),
    );
    const now = new Date();

    await this.atomicPhase_(async (manager) => {
      const repo = manager.withRepository(
        this.productAlertSubscriptionRepository_,
      );
      this.repoManager = new ProductAlertRepositoryManager(repo);

      for (const subscription of sentSubscriptions) {
        subscription.status = ProductAlertStatus.NOTIFIED;
        subscription.notified_at = now;
        await this.repoManager.save(subscription);
      }
    });

    console.log(
      `[ProductAlertService] Marked ${sentSubscriptions.length}/${pendingSubscriptions.length} subscriptions as notified for variant ${variantId}`,
    );
  }

  /**
   * Loads a subscription under a pessimistic row lock and checks it is pending.
   * notifySubscriber and cancelSubscription both use it, so the pending rule
   * and its messages live in one place. Must run inside a transaction.
   */
  private async findPendingForUpdate(
    repoManager: ProductAlertRepositoryManager,
    subscriptionId: string,
  ): Promise<ProductAlertSubscription> {
    const subscription = await repoManager.findOne(
      { id: subscriptionId },
      { lock: { mode: "pessimistic_write" } },
    );
    if (!subscription) {
      throw new MedusaError(
        MedusaError.Types.NOT_FOUND,
        `Subscription ${subscriptionId} not found`,
      );
    }

    if (subscription.status !== ProductAlertStatus.PENDING) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `Subscription ${subscriptionId} is not pending`,
      );
    }

    return subscription;
  }

  /**
   * Manually sends the back-in-stock email to one pending subscriber whose
   * variant is in stock. The row is locked for the whole transaction, so a
   * concurrent request waits and then sees it as notified. The notified state
   * is saved before the email is sent; if the send fails, the transaction
   * rolls the state back so a retry can send it again.
   */
  async notifySubscriber(
    subscriptionId: string,
  ): Promise<ProductAlertSubscription> {
    return this.atomicPhase_(async (manager) => {
      const repoManager = new ProductAlertRepositoryManager(
        manager.withRepository(this.productAlertSubscriptionRepository_),
      );

      const subscription = await this.findPendingForUpdate(
        repoManager,
        subscriptionId,
      );

      const variantProduct = await this.validator.validateVariant(
        subscription.variant_id,
      );
      if (!variantProduct) {
        throw new MedusaError(
          MedusaError.Types.NOT_FOUND,
          `Variant ${subscription.variant_id} not found`,
        );
      }

      const { variant, product } = variantProduct;
      if (this.validator.isOutOfStock(variant)) {
        throw new MedusaError(
          MedusaError.Types.NOT_ALLOWED,
          `Variant ${subscription.variant_id} is out of stock`,
        );
      }

      subscription.status = ProductAlertStatus.NOTIFIED;
      subscription.notified_at = new Date();
      const notified = await repoManager.save(subscription);

      await this.notifier.sendEmailCustomer(subscription, variant, product);

      return notified;
    });
  }

  /**
   * Cancels a pending subscription from the admin. The row is kept as
   * cancelled, so it leaves the active lists but its history survives.
   * The row is locked like notifySubscriber, so a cancel and a notify on the
   * same subscription run one after the other and the pending check holds.
   */
  async cancelSubscription(
    subscriptionId: string,
  ): Promise<ProductAlertSubscription> {
    return this.atomicPhase_(async (manager) => {
      const repoManager = new ProductAlertRepositoryManager(
        manager.withRepository(this.productAlertSubscriptionRepository_),
      );

      const subscription = await this.findPendingForUpdate(
        repoManager,
        subscriptionId,
      );

      subscription.status = ProductAlertStatus.CANCELLED;
      return repoManager.save(subscription);
    });
  }

  /**
   * Get all subscriptions for an email
   */
  async listByEmail(email: string): Promise<ProductAlertSubscription[]> {
    const repo = this.activeManager_.withRepository(
      this.productAlertSubscriptionRepository_,
    );
    this.repoManager = new ProductAlertRepositoryManager(repo);

    return this.repoManager.find(
      { email: email.toLowerCase() },
      { created_at: "DESC" },
    );
  }

  /**
  /**
   * One page of variants that have at least one active (pending or notified)
   * subscription, with product info and per-status counts. `count` is the
   * total number of such variants, across all pages.
   */
  async listVariantsWithActiveSubscriptions({
    limit,
    offset,
  }: {
    limit: number;
    offset: number;
  }): Promise<{ variants: ActiveSubscriptionVariant[]; count: number }> {
    const statuses = [ProductAlertStatus.PENDING, ProductAlertStatus.NOTIFIED];

    const [rows, countRows] = await Promise.all([
      this.activeManager_.query(
        `SELECT s.variant_id,
                v.title AS variant_title,
                v.sku,
                v.barcode,
                v.inventory_quantity,
                p.id AS product_id,
                p.title AS product_title,
                p.thumbnail,
                COUNT(s.id) FILTER (WHERE s.status = $1) AS pending_count,
                COUNT(s.id) FILTER (WHERE s.status = $2) AS notified_count,
                MAX(s.created_at) AS last_subscribed_at
           FROM product_alert_subscription s
           LEFT JOIN product_variant v ON v.id = s.variant_id
           LEFT JOIN product p ON p.id = v.product_id
          WHERE s.status IN ($1, $2)
          GROUP BY s.variant_id, v.id, p.id
          ORDER BY last_subscribed_at DESC, s.variant_id ASC
          LIMIT $3 OFFSET $4`,
        [...statuses, limit, offset],
      ),
      this.activeManager_.query(
        `SELECT COUNT(DISTINCT s.variant_id) AS count
           FROM product_alert_subscription s
          WHERE s.status IN ($1, $2)`,
        statuses,
      ),
    ]);

    return {
      variants: rows.map((row) => {
        const inventoryQuantity =
          row.inventory_quantity === null
            ? null
            : Number(row.inventory_quantity);

        return {
          ...row,
          inventory_quantity: inventoryQuantity,
          in_stock: !isOutOfStockQuantity(inventoryQuantity),
          pending_count: Number(row.pending_count),
          notified_count: Number(row.notified_count),
        };
      }),
      count: Number(countRows[0]?.count ?? 0),
    };
  }

  /**
   * List pending and notified subscribers of a variant. Each subscription
   * appears once: the customer matching its email is a registered account when
   * one exists, otherwise a guest customer record, otherwise none.
   */
  async listActiveSubscribers(
    variantId: string,
  ): Promise<ActiveSubscriber[]> {
    return this.activeManager_.query(
      `SELECT s.id,
              s.email,
              s.created_at,
              s.status,
              s.notified_at,
              c.id AS customer_id,
              c.first_name,
              c.last_name
         FROM product_alert_subscription s
         LEFT JOIN LATERAL (
           SELECT cu.id, cu.first_name, cu.last_name
             FROM customer cu
            WHERE cu.email = s.email
              AND cu.deleted_at IS NULL
            ORDER BY cu.has_account DESC, cu.created_at ASC
            LIMIT 1
         ) c ON true
        WHERE s.variant_id = $1
          AND s.status IN ($2, $3)
        ORDER BY s.created_at DESC`,
      [variantId, ProductAlertStatus.PENDING, ProductAlertStatus.NOTIFIED],
    );
  }

  /**
   * Get pending subscriptions count for a variant
   */
  async getPendingCount(variantId: string): Promise<number> {
    const repo = this.activeManager_.withRepository(
      this.productAlertSubscriptionRepository_,
    );
    this.repoManager = new ProductAlertRepositoryManager(repo);

    return this.repoManager.count({
      variant_id: variantId,
      status: ProductAlertStatus.PENDING,
    });
  }
}

export default ProductAlertService;
