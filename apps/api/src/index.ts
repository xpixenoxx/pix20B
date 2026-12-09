import { app } from "./app";
import type { WorkerBindings } from "./bindings";
import { AuthRateLimiterDO } from "./durable-objects/auth-rate-limiter.do";
import { InventoryGateDO } from "./durable-objects/inventory-gate.do";
import { InvoiceSequenceDO } from "./durable-objects/invoice-sequence.do";
import { dispatchScheduled } from "./scheduled/dispatcher";

export { AuthRateLimiterDO, InventoryGateDO, InvoiceSequenceDO };

export default {
  fetch(
    request: Request,
    env: WorkerBindings,
    ctx: ExecutionContext
  ): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  scheduled(
    controller: ScheduledController,
    env: WorkerBindings,
    ctx: ExecutionContext
  ): Promise<void> {
    return dispatchScheduled(controller, env, ctx);
  }
} satisfies ExportedHandler<WorkerBindings>;
