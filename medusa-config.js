const dotenv = require("dotenv");
const path = require("path");

let ENV_FILE_NAME = "";
switch (process.env.NODE_ENV) {
  case "production":
    ENV_FILE_NAME = ".env.production";
    break;
  case "staging":
    ENV_FILE_NAME = ".env.staging";
    break;
  case "test":
    ENV_FILE_NAME = ".env.test";
    break;
  case "development":
  default:
    ENV_FILE_NAME = ".env.local";
    break;
}

try {
  console.log("current ADMIN_CORS = ", process.env.ADMIN_CORS);
  console.log("current STORE_CORS = ", process.env.STORE_CORS);
  console.log(
    "current MEDUSA_ADMIN_BACKEND = ",
    process.env.MEDUSA_ADMIN_BACKEND_URL,
  );
  dotenv.config({ path: process.cwd() + "/.env" });
  dotenv.config({ path: process.cwd() + "/" + ENV_FILE_NAME, override: true });
  console.log("Loaded ENV file: ", process.cwd() + "/" + ENV_FILE_NAME);
  console.log("ADMIN_CORS = ", process.env.ADMIN_CORS);
  console.log("STORE_CORS = ", process.env.STORE_CORS);
  console.log("MEDUSA_ADMIN_BACKEND = ", process.env.MEDUSA_ADMIN_BACKEND_URL);
  console.log("BUCKET URL = ", process.env.R2_PUBLIC_URL);
} catch (e) {}

const DATABASE_URL =
  process.env.DATABASE_URL || "postgres://localhost/medusa-store";

const REDIS_URL = process.env.REDIS_URL?.trim() || "";
const useRedis = REDIS_URL.length > 0;

const plugins = [
  {
    resolve: "@medusajs/admin",
    options: {
      serve: false,
      develop: {
        open: false,
        port: 7001,
        host: "localhost",
        allowedHosts: "auto",
      },
    },
  },
  `medusa-fulfillment-manual`,

  {
    resolve: "medusa-file-r2",
    options: {
      account_id: process.env.R2_ACCOUNT_ID,
      access_key: process.env.R2_ACCESS_KEY,
      secret_key: process.env.R2_SECRET_KEY,
      bucket: process.env.R2_BUCKET_NAME,
      public_url: process.env.R2_PUBLIC_URL,
    },
  },
  `medusa-payment-manual`,
  {
    resolve: `./plugins/medusa-payment-paypal`,
    // resolve: `medusa-payment-paypal`,
    options: {
      client_id: process.env.PAYPAL_CLIENT_ID,
      client_secret: process.env.PAYPAL_CLIENT_SECRET,
      sandbox: process.env.PAYPAL_SANDBOX === "true",
      auth_webhook_id: process.env.PAYPAL_AUTH_WEBHOOK_ID,
      capture: true,
    },
  },
  {
    resolve: `medusa-payment-stripe`,
    options: {
      api_key: process.env.STRIPE_API_KEY,
      webhook_secret: process.env.STRIPE_WEBHOOK_SECRET,
      capture: true,
      automatic_payment_methods: true,
    },
  },
  {
    resolve: `./plugins/medusa-payment-bizum`,
    options: {
      api_key: process.env.STRIPE_API_KEY,
      webhook_secret: process.env.STRIPE_WEBHOOK_SECRET,
      capture: true,
      automatic_payment_methods: false,
    },
  },
];

// FBM is opt-in and starts in dry-run; AMAZON_FBM_ENABLED alone cannot enable stock writes. In live,
// writes also need AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR equal to the seller and settings in active
// mode, which only a confirmed activation review sets (see the plugin RUNBOOK).
if (process.env.AMAZON_FBM_ENABLED === "true") {
  plugins.push({
    resolve: path.resolve(__dirname, "plugins/medusa-plugin-amazon-fbm"),
    options: {
      environment: process.env.AMAZON_FBM_ENVIRONMENT || "mock",
      seller_id: process.env.AMAZON_FBM_SELLER_ID,
      marketplace_ids: process.env.AMAZON_FBM_MARKETPLACE_IDS?.split(",").map(id => id.trim()).filter(Boolean),
      history_cutoff: process.env.AMAZON_FBM_HISTORY_CUTOFF,
      default_buffer: Number(process.env.AMAZON_FBM_DEFAULT_BUFFER || 0),
      endpoint: process.env.AMAZON_FBM_ENDPOINT,
      client_id: process.env.AMAZON_FBM_CLIENT_ID,
      client_secret: process.env.AMAZON_FBM_CLIENT_SECRET,
      refresh_token: process.env.AMAZON_FBM_REFRESH_TOKEN,
      live_writes_authorized_for: process.env.AMAZON_FBM_LIVE_WRITES_AUTHORIZED_FOR,
    },
  });
}

const modules = useRedis
  ? {
      eventBus: {
        resolve: "@medusajs/event-bus-redis",
        options: {
          redisUrl: REDIS_URL,
        },
      },
      cacheService: {
        resolve: "@medusajs/cache-redis",
        options: {
          redisUrl: REDIS_URL,
        },
      },
    }
  : {
      eventBus: {
        resolve: "@medusajs/event-bus-local",
      },
      cacheService: {
        resolve: "@medusajs/cache-inmemory",
      },
    };

/** @type {import('@medusajs/medusa').ConfigModule["projectConfig"]} */
const projectConfig = {
  jwtSecret: process.env.JWT_SECRET,
  cookieSecret: process.env.COOKIE_SECRET,
  store_cors: process.env.STORE_CORS,
  admin_cors: process.env.ADMIN_CORS,
  auth_cors: process.env.AUTH_CORS,
  database_url: DATABASE_URL,
  redis_url: REDIS_URL || undefined,
};

/** @type {import('@medusajs/medusa').ConfigModule} */
module.exports = {
  projectConfig,
  plugins,
  modules,
  featureFlags: {
    tax_inclusive_pricing: true,
    product_categories: true,
  },
};
