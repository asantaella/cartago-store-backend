import { MedusaResponse } from "@medusajs/medusa";
import { MedusaError } from "@medusajs/utils";

const STATUS_BY_ERROR_TYPE: Record<string, number> = {
  [MedusaError.Types.NOT_FOUND]: 404,
  [MedusaError.Types.NOT_ALLOWED]: 400,
};

/**
 * Maps a product alert service error to an HTTP response. Known domain errors
 * keep their message. Anything unmapped is logged and answered with a generic
 * message, so internal failures never reach the admin client.
 */
export const respondWithServiceError = (
  res: MedusaResponse,
  error: any,
  action: string,
): void => {
  const status = STATUS_BY_ERROR_TYPE[error?.type] ?? 500;

  if (status === 500) {
    console.error(`[ProductAlerts Admin] ${action} error:`, error);
    res.status(500).json({
      type: "unknown_error",
      message: "Internal server error",
    });
    return;
  }

  res.status(status).json({
    type: error.type,
    message: error.message,
  });
};
