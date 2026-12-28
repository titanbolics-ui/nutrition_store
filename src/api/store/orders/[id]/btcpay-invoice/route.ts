import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { isConfigured } from "../../../../../utils/btcpay-client"
import {
  getOrCreateOrderInvoice,
  getOrderInvoice,
} from "../../../../../utils/btcpay-invoice"
import { checkRateLimit } from "../../../../../utils/rate-limit"

// BTCPay invoice for a crypto / Cash App order. Keyed by order id (ULID), like
// the core GET /store/orders/:id the order pages already use. Calls usually come
// from the storefront server, so the limiter keys on ip + order, not ip alone.

function limited(req: MedusaRequest, kind: string, max: number, windowMs: number) {
  const ip = req.ip || req.socket?.remoteAddress || "unknown"
  return !checkRateLimit(`btcpay:${kind}:${ip}:${req.params.id}`, { max, windowMs })
}

// GET /store/orders/:id/btcpay-invoice — current state; also captures a settled
// invoice if the webhook was missed. Polled by the order page.
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  if (!isConfigured()) return res.json({ enabled: false })
  if (limited(req, "status", 120, 10 * 60_000)) {
    return res.status(429).json({ message: "Too many requests. Please try again later." })
  }

  try {
    const result = await getOrderInvoice(req.scope, req.params.id)
    if (!result) return res.status(404).json({ message: "Order not found." })
    res.json({ enabled: true, ...result })
  } catch (err: any) {
    req.scope.resolve(ContainerRegistrationKeys.LOGGER).error(
      `[btcpay] status for order ${req.params.id} failed: ${err?.message}`
    )
    res.status(502).json({ message: "Payment processor is unavailable. Please try again." })
  }
}

// POST /store/orders/:id/btcpay-invoice — open invoice for the amount due
// (reused while it is still valid, otherwise a new one).
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  if (!isConfigured()) return res.json({ enabled: false })
  if (limited(req, "create", 10, 10 * 60_000)) {
    return res.status(429).json({ message: "Too many requests. Please try again later." })
  }

  try {
    const result = await getOrCreateOrderInvoice(req.scope, req.params.id)
    if (!result) return res.status(404).json({ message: "Order not found." })
    res.json({ enabled: true, ...result })
  } catch (err: any) {
    req.scope.resolve(ContainerRegistrationKeys.LOGGER).error(
      `[btcpay] invoice for order ${req.params.id} failed: ${err?.message}`
    )
    res.status(502).json({ message: "Payment processor is unavailable. Please try again." })
  }
}
