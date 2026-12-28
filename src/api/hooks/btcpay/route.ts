import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { getStoreId, verifyWebhookSignature } from "../../../utils/btcpay-client"
import { syncInvoice } from "../../../utils/btcpay-invoice"

const HANDLED_EVENTS = [
  "InvoiceProcessing",
  "InvoiceSettled",
  "InvoiceExpired",
  "InvoiceInvalid",
]

/**
 * BTCPay store webhook (BTCPay → Store → Webhooks):
 *   https://<backend>/hooks/btcpay, events Processing / Settled / Expired / Invalid,
 *   secret = BTCPAY_WEBHOOK_SECRET.
 *
 * Signature: `BTCPay-Sig: sha256=HMAC(secret, rawBody)` — raw body preserved via
 * middlewares.ts. The body only tells us WHICH invoice changed; syncInvoice
 * re-reads it from the API and checks store + order before capturing.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER) as any

  const rawBody = (req as any).rawBody?.toString?.() ?? JSON.stringify(req.body)
  const sig = (req.headers["btcpay-sig"] as string) ?? undefined
  if (!verifyWebhookSignature(rawBody, sig)) {
    logger.warn("[btcpay webhook] invalid signature — rejected")
    return res.status(401).json({ ok: false })
  }

  const body = req.body as any
  const type: string = body?.type ?? ""
  const invoiceId: string | undefined = body?.invoiceId
  const orderId: string | undefined = body?.metadata?.orderId

  // Always 200 fast — BTCPay retries non-2xx; GET polling covers missed work
  res.json({ ok: true })

  if (!HANDLED_EVENTS.includes(type) || !invoiceId || !orderId) return
  if (body?.storeId && body.storeId !== getStoreId()) return

  try {
    const result = await syncInvoice(req.scope as any, orderId, invoiceId)
    logger.info(`[btcpay webhook] ${type} ${invoiceId} → ${result?.status ?? "ignored"}`)
  } catch (err: any) {
    logger.error(`[btcpay webhook] ${type} ${invoiceId} failed: ${err?.message}`)
  }
}
