const test = require("node:test");
process.env.MEDUSA_DISABLE_TELEMETRY = "true";
const assert = require("node:assert/strict");
const path = require("node:path");
const { createContainer, asValue } = require("awilix");

const pluginPath = path.resolve(__dirname, "..");
const host = (file) => require(`@medusajs/medusa/dist/${file}`);
const flags = host("loaders/feature-flags").default({ featureFlags: {
  tax_inclusive_pricing: true, product_categories: true,
} });

test("Medusa discovers and registers the opt-in local package without a build", async () => {
  assert.equal(require("@medusajs/medusa/package.json").version, "1.20.11");
  const { getResolvedPlugins } = host("loaders/helpers/resolve-plugins");
  const container = createContainer();
  container.register({ manager: asValue({}) });
  const [plugin] = getResolvedPlugins(process.cwd(), {
    plugins: [{ resolve: pluginPath, options: { environment: "mock", seller_id: "seller-test" } }],
  });
  await host("loaders/plugins").registerServices(plugin, container);
  assert.deepEqual(container.resolve("amazonFbmService").capabilities(), {
    mode: "dry-run", inventory_writes: false, amazon_writes: false,
    reason: "host_write_guarantees_unproven",
  });
});

test("Medusa discovers and executes plugin migrations on an isolated database", async (t) => {
  const { DataSource } = require("typeorm");
  const pg = require("./postgres")(t);
  const { coreMigrations } = host("commands/utils/get-migrations").default(pg.scratch, flags);
  assert.ok(coreMigrations.some((m) => m.name === "AmazonFbmFoundation1760000000000"));
  const db = await new DataSource({ ...pg.options, migrations: coreMigrations }).initialize();
  t.after(() => db.destroy());
  const executed = await db.runMigrations();
  assert.ok(executed.some((m) => m.name === "AmazonFbmFoundation1760000000000"));
  assert.deepEqual(await db.runMigrations(), []);
});

test("host configuration preserves existing plugins and modules until explicitly opted in", () => {
  const vm = require("node:vm");
  const fs = require("node:fs");
  const root = path.resolve(__dirname, "../../..");
  function config(env) {
    const sandbox = { module: { exports: {} }, __dirname: root, console: { log() {} },
      process: { env, cwd: () => root },
      require: (id) => id === "dotenv" ? { config() {} } : require(id),
    };
    vm.runInNewContext(fs.readFileSync(`${root}/medusa-config.js`, "utf8"), sandbox);
    return JSON.parse(JSON.stringify(sandbox.module.exports));
  }
  const disabled = config({});
  const enabled = config({ AMAZON_FBM_ENABLED: "true", AMAZON_FBM_SELLER_ID: "seller-test" });
  assert.equal(disabled.plugins.some((p) => p.resolve?.includes("amazon-fbm")), false);
  assert.deepEqual(enabled.plugins.slice(0, -1), disabled.plugins);
  assert.deepEqual(enabled.modules, disabled.modules);
  assert.equal(enabled.modules.inventoryService, undefined);
  assert.equal(enabled.modules.stockLocationService, undefined);
  assert.equal(enabled.plugins.at(-1).resolve, pluginPath);
  assert.equal(enabled.plugins.at(-1).options.live_writes_authorized_for, undefined, "live writes stay unauthorized by default");
  const authorized = config({ AMAZON_FBM_ENABLED: "true", AMAZON_FBM_SELLER_ID: "seller-test", AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR: "seller-test" });
  assert.equal(authorized.plugins.at(-1).options.live_writes_authorized_for, "seller-test");
});

test("actual legacy host hold reduces checkout availability and release restores it", async (t) => {
  const pg = require("./postgres")(t);
  const { coreMigrations } = host("commands/utils/get-migrations").default(pg.scratch, flags);
  const models = host("loaders/models").default({ rootDirectory: pg.scratch }, { register: false });
  const { DataSource } = require("typeorm");
  const db = await new DataSource({ ...pg.options, entities: models, migrations: coreMigrations }).initialize();
  // Real core repositories resolve this exported datasource. Do not pass a URL:
  // pg connectionString can override a socket-only host in driver extra options.
  host("loaders/database").dataSource = db;
  t.after(() => db.destroy());
  await db.runMigrations();
  const repository = (name) => host(`repositories/${name}`).default;
  const service = (name) => host(`services/${name}`).default;
  const manager = db.manager;
  const stagedJobService = new (service("staged-job"))({ manager, stagedJobRepository: repository("staged-job") });
  const eventBusService = new (service("event-bus"))({ manager, stagedJobService }, {}, false);
  const productVariantService = new (service("product-variant"))({ manager,
    productVariantRepository: repository("product-variant"), eventBusService,
  });
  const productVariantInventoryService = new (service("product-variant-inventory"))({ manager,
    productVariantService, eventBusService, featureFlagRouter: flags, inventoryService: undefined,
  });
  const lineItemService = new (service("line-item"))({ manager });
  const cartService = new (service("cart"))({ manager, cartRepository: repository("cart"),
    lineItemService, productVariantInventoryService, featureFlagRouter: flags,
  });
  // Synthetic fixtures only. Assertions use Medusa's public inventory/cart interfaces.
  const { Product, ProductVariant, Region, Cart } = host("models");
  await db.getRepository(Product).save(db.getRepository(Product).create({ id: "prod-probe", title: "Probe" }));
  await db.getRepository(ProductVariant).save(db.getRepository(ProductVariant).create({
    id: "variant-probe", product_id: "prod-probe", title: "Probe", sku: "FBM-PROBE",
    inventory_quantity: 5, manage_inventory: true, allow_backorder: false,
  }));
  await db.getRepository(Region).save(db.getRepository(Region).create({ id: "reg-probe", name: "Probe", currency_code: "eur", tax_rate: 0 }));
  await db.getRepository(Cart).save(db.getRepository(Cart).create({ id: "cart-probe", region_id: "reg-probe" }));
  assert.equal(await productVariantInventoryService.confirmInventory("variant-probe", 5), true);
  await productVariantInventoryService.reserveQuantity("variant-probe", 2);
  assert.equal((await productVariantService.retrieve("variant-probe")).inventory_quantity, 3);
  assert.equal(await productVariantInventoryService.confirmInventory("variant-probe", 3), true);
  assert.equal(await productVariantInventoryService.confirmInventory("variant-probe", 4), false);
  await assert.rejects(() => cartService.addLineItem("cart-probe", {
    variant_id: "variant-probe", quantity: 4, title: "Probe",
  }, { validateSalesChannels: false }), /does not have the required inventory/);
  await productVariantInventoryService.deleteReservationsByLineItem("synthetic-only", "variant-probe", 2);
  assert.equal((await productVariantService.retrieve("variant-probe")).inventory_quantity, 5);
  assert.equal(await productVariantInventoryService.confirmInventory("variant-probe", 5), true);
  const events = await stagedJobService.list();
  assert.ok(events.some((event) => event.event_name === "product-variant.updated"));
  // Characterize why this cannot yet be a production Amazon hold adapter:
  // legacy release has no persistent reservation identity and reserve has no guard.
  await productVariantInventoryService.deleteReservationsByLineItem("synthetic-only", "variant-probe", 2);
  assert.equal((await productVariantService.retrieve("variant-probe")).inventory_quantity, 7);
  await productVariantInventoryService.reserveQuantity("variant-probe", 8);
  assert.equal((await productVariantService.retrieve("variant-probe")).inventory_quantity, -1);
});
