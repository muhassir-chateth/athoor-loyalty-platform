import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { createRedemptionRateLimiter } from "../plugins/rateLimit.js";
import { requireCustomerScope } from "../auth/customerScope.js";
import { isRewardId, type RewardId } from "../rewards/catalog.js";
import { RewardCheckoutError, type RewardCheckoutService } from "../redemption/rewardCheckout.js";
import { InvalidVoucherAmountError } from "../redemption/voucherAmount.js";

const checkoutBody = z.object({
  rewardId: z.custom<RewardId>(isRewardId),
  amountGBP: z.string().max(16),
  items: z.array(z.object({
    variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/),
    quantity: z.number().int().min(1).max(20),
  }).strict()).min(1).max(20),
}).strict().refine(body => new Set(body.items.map(item => item.variantId)).size === body.items.length);

export function registerRewardCheckoutRoutes(app: FastifyInstance, checkout: RewardCheckoutService) {
  async function respond(reply: FastifyReply, work: () => Promise<unknown>) {
    reply.header("Cache-Control", "private, no-store");
    try {
      return await work();
    } catch (err) {
      if (err instanceof InvalidVoucherAmountError) return reply.code(400).send({ error: "reward_minimum" });
      if (err instanceof RewardCheckoutError) {
        return reply.code(err.code === "checkout_unavailable" ? 503 : 409).send({ error: err.code });
      }
      return reply.code(503).send({ error: "checkout_unavailable" });
    }
  }

  app.get("/reward-checkout", async (request, reply) => {
    const { customerId } = requireCustomerScope(request);
    return respond(reply, () => checkout.get(customerId));
  });
  const limit = createRedemptionRateLimiter();
  app.post("/reward-checkout", { preHandler: limit }, async (request, reply) => {
    const { customerId } = requireCustomerScope(request);
    const body = checkoutBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_basket" });
    const { rewardId, amountGBP, items } = body.data;
    return respond(reply, () => checkout.start(customerId, rewardId, amountGBP, items));
  });
  app.post("/reward-checkout/cancel", { preHandler: limit }, async (request, reply) => {
    const { customerId } = requireCustomerScope(request);
    return respond(reply, () => checkout.cancel(customerId));
  });
}
