import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import ProductAlertService from "../../../services/product-alert";
import { respondWithServiceError } from "./respond-with-error";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const toInt = (value: unknown, fallback: number): number => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

// GET /admin/product-alerts?limit=20&offset=0
// Lists one page of variants with pending or notified back-in-stock
// subscriptions, with the count of each status. `count` is the total across
// all pages.
export const GET = async (
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> => {
  const productAlertService: ProductAlertService =
    req.scope.resolve("productAlertService");

  const limit = Math.min(
    Math.max(toInt(req.query.limit, DEFAULT_LIMIT), 1),
    MAX_LIMIT,
  );
  const offset = Math.max(toInt(req.query.offset, 0), 0);

  try {
    const { variants, count } =
      await productAlertService.listVariantsWithActiveSubscriptions({
        limit,
        offset,
      });

    res.status(200).json({ variants, count, limit, offset });
  } catch (error: any) {
    respondWithServiceError(res, error, "list variants");
  }
};
