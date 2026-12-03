import { MedusaRequest, MedusaResponse } from "@medusajs/medusa";
import { MedusaError } from "@medusajs/utils";
import ProductAlertService from "../../../../../../services/product-alert";

const STATUS_BY_ERROR_TYPE: Record<string, number> = {
  [MedusaError.Types.NOT_FOUND]: 404,
  [MedusaError.Types.NOT_ALLOWED]: 400,
};

// POST /admin/product-alerts/subscriptions/:id/notify
// Sends the back-in-stock email to one pending subscriber of an in-stock
// variant and marks the subscription as notified.
export const POST = async (
  req: MedusaRequest,
  res: MedusaResponse,
): Promise<void> => {
  const productAlertService: ProductAlertService =
    req.scope.resolve("productAlertService");

  try {
    const subscription = await productAlertService.notifySubscriber(
      req.params.id as string,
    );

    res.status(200).json({ subscription });
  } catch (error: any) {
    const status = STATUS_BY_ERROR_TYPE[error?.type] ?? 500;
    if (status === 500) {
      console.error("[ProductAlerts Admin] notify subscriber error:", error);
    }
    res.status(status).json({
      type: error?.type ?? "unknown_error",
      message: error?.message ?? "Internal server error",
    });
  }
};
