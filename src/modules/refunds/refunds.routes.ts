import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  createRefundRequestInput,
  executeRefundInput,
  itemCancellationInput,
  itemCancellationItemId,
  orderCancelInput,
  orderCancellationOrderId,
  reconcileRefundInput,
  refundDecisionInput,
  refundListQuery,
  refundRequestId,
} from "./refunds.schema.ts";
import {
  executeRefundRequest,
  reconcileRefundRequest,
} from "./refunds.execution.service.ts";
import {
  approveRefundRequest,
  createManualRefundRequest,
  listRefundRequests,
  readRefundRequest,
  rejectRefundRequest,
} from "./refunds.requests.service.ts";
import { cancelOrder, cancelOrderItem } from "./refunds.service.ts";

export const orderCancellationRoutes = Router();

orderCancellationRoutes.post(
  "/:orderId/items/:itemId/cancellations",
  async (req, res) => {
    const token = requireToken(req);
    const orderId = orderCancellationOrderId.parse(req.params.orderId);
    const itemId = itemCancellationItemId.parse(req.params.itemId);
    const input = itemCancellationInput.parse(req.body ?? {});
    const result = await cancelOrderItem(token, orderId, itemId, input);
    res.status(result.replayed ? 200 : 201).json(result);
  },
);

orderCancellationRoutes.post("/:orderId/cancel", async (req, res) => {
  const token = requireToken(req);
  const orderId = orderCancellationOrderId.parse(req.params.orderId);
  const input = orderCancelInput.parse(req.body ?? {});
  res.json(await cancelOrder(token, orderId, input));
});

/** Staff refund request, inspection, approval, and rejection routes. */
export const refundRoutes = Router();

refundRoutes.get("/", async (req, res) => {
  const token = requireToken(req);
  const query = refundListQuery.parse(req.query);
  res.json(await listRefundRequests(token, query));
});

refundRoutes.post("/", async (req, res) => {
  const token = requireToken(req);
  const input = createRefundRequestInput.parse(req.body ?? {});
  const result = await createManualRefundRequest(token, input);
  res.status(result.replayed ? 200 : 201).json(result);
});

refundRoutes.get("/:id", async (req, res) => {
  const token = requireToken(req);
  const id = refundRequestId.parse(req.params.id);
  res.json(await readRefundRequest(token, id));
});

refundRoutes.post("/:id/approve", async (req, res) => {
  const token = requireToken(req);
  const id = refundRequestId.parse(req.params.id);
  const input = refundDecisionInput.parse(req.body ?? {});
  res.json(await approveRefundRequest(token, id, input));
});

refundRoutes.post("/:id/reject", async (req, res) => {
  const token = requireToken(req);
  const id = refundRequestId.parse(req.params.id);
  const input = refundDecisionInput.parse(req.body ?? {});
  res.json(await rejectRefundRequest(token, id, input));
});

refundRoutes.post("/:id/execute", async (req, res) => {
  const token = requireToken(req);
  const id = refundRequestId.parse(req.params.id);
  const input = executeRefundInput.parse(req.body ?? {});
  const result = await executeRefundRequest(token, id, input);
  res.status(result.replayed ? 200 : 201).json(result);
});

refundRoutes.post("/:id/reconcile", async (req, res) => {
  const token = requireToken(req);
  const id = refundRequestId.parse(req.params.id);
  const input = reconcileRefundInput.parse(req.body ?? {});
  res.json(await reconcileRefundRequest(token, id, input));
});
