import { MedusaContainer } from "@medusajs/framework"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { capturePaymentWorkflow } from "@medusajs/medusa/core-flows"
import {
  BtcpayInvoice,
  BtcpayPaymentMethod,
  createInvoice,
  getInvoice,
  getPaymentMethods,
  getStoreId,
} from "./btcpay-client"

// One BTCPay invoice per order (created from the order page, never at checkout).
// The invoice pays the order's authorized crypto / Cash App payment; once BTCPay
// settles it (1 confirmation) we capture that payment, which fires the existing
// payment.captured chain (email, Sheets sync, "Paid" status). Manual Capture in
// the admin stays as the fallback.

export const BTCPAY_PROVIDER_IDS = [
  "pp_crypto-manual_crypto-manual",
  "pp_cash-app_cash-app",
]
export const BTCPAY_METADATA_KEY = "btcpay"

export type Eligibility = "ok" | "paid" | "unsupported" | "canceled"
export type PublicStatus = "new" | "detected" | "paid" | "expired" | "paid_late" | "invalid"

export type BtcpayMeta = {
  invoice_id: string
  amount: number
  status: PublicStatus
  created_at: string
  late_notified?: boolean
}

export type PublicInvoiceView = {
  status: PublicStatus
  usd_amount: number
  currency: string
  btc_amount: string | null
  btc_due: string | null
  address: string | null
  payment_link: string | null
  expires_at: string | null
  checkout_link: string | null
}

function parseNum(v: unknown): number {
  if (typeof v === "number") return v
  if (typeof v === "string") return parseFloat(v) || 0
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>
    if ("numeric_" in o) return parseFloat(String(o.numeric_)) || 0
    if ("value" in o)    return parseFloat(String(o.value)) || 0
  }
  return 0
}

const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.005

const ORDER_FIELDS = [
  "id",
  "display_id",
  "status",
  "currency_code",
  "metadata",
  "summary",
  "payment_collections.payments.id",
  "payment_collections.payments.provider_id",
  "payment_collections.payments.amount",
  "payment_collections.payments.captured_at",
  "payment_collections.payments.canceled_at",
]

export async function loadOrderForBtcpay(container: MedusaContainer, orderId: string) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: ORDER_FIELDS,
    filters: { id: orderId },
  })
  return (data[0] as any) ?? null
}

export function pendingDifference(order: any): number {
  return parseNum(order?.summary?.pending_difference)
}

function payments(order: any): any[] {
  return (order?.payment_collections ?? [])
    .filter(Boolean)
    .flatMap((pc: any) => pc.payments ?? [])
    .filter(Boolean)
}

/** The authorized, not yet captured crypto / Cash App payment the invoice pays. */
export function payablePayment(order: any): any | null {
  return (
    payments(order).find(
      (p) =>
        BTCPAY_PROVIDER_IDS.includes(p.provider_id) && !p.captured_at && !p.canceled_at
    ) ?? null
  )
}

export function eligibility(order: any): Eligibility {
  if (!order || order.status === "canceled") return "canceled"
  if (pendingDifference(order) <= 0) return "paid"
  // order-edit top-ups (collection without a payment) stay on the manual flow
  return payablePayment(order) ? "ok" : "unsupported"
}

export function getMeta(order: any): BtcpayMeta | null {
  const meta = order?.metadata?.[BTCPAY_METADATA_KEY]
  return meta && typeof meta === "object" && meta.invoice_id ? (meta as BtcpayMeta) : null
}

export function mapStatus(invoice: BtcpayInvoice): PublicStatus {
  switch (invoice.status) {
    case "Settled":
      return "paid"
    case "Processing":
      return "detected"
    case "Expired":
      return invoice.additionalStatus === "PaidLate" || invoice.additionalStatus === "PaidPartial"
        ? "paid_late"
        : "expired"
    case "Invalid":
      return "invalid"
    default:
      return "new"
  }
}

function belongsTo(invoice: BtcpayInvoice, orderId: string): boolean {
  return invoice.storeId === getStoreId() && invoice.metadata?.orderId === orderId
}

async function saveMeta(container: MedusaContainer, order: any, meta: BtcpayMeta) {
  const orderModule = container.resolve(Modules.ORDER) as any
  await orderModule.updateOrders([
    { id: order.id, metadata: { ...(order.metadata ?? {}), [BTCPAY_METADATA_KEY]: meta } },
  ])
  order.metadata = { ...(order.metadata ?? {}), [BTCPAY_METADATA_KEY]: meta }
}

async function notifyPaidLate(container: MedusaContainer, order: any, invoice: BtcpayInvoice) {
  const notification = container.resolve(Modules.NOTIFICATION) as any
  await notification.createNotifications({
    to: "",
    channel: "feed",
    template: "admin-ui",
    data: {
      title: `Order #${order.display_id}: BTC paid after expiry`,
      description:
        `BTCPay invoice ${invoice.id} received a payment after the rate lock expired ` +
        `(${invoice.additionalStatus}). Check the amount in BTCPay and capture manually.`,
    },
  })
}

// Webhook and status polling can hit the same order at once — serialize per order
// so a settled invoice is captured exactly once.
const locks = new Map<string, Promise<unknown>>()
function withOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(orderId) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  locks.set(orderId, next)
  next.finally(() => {
    if (locks.get(orderId) === next) locks.delete(orderId)
  }).catch(() => undefined)
  return next
}

export type SyncResult = { order: any; invoice: BtcpayInvoice; status: PublicStatus } | null

/**
 * Re-read the invoice from BTCPay (never trust a webhook body) and apply it:
 * Settled → capture the payable payment once; Expired + PaidLate → notify the
 * admin once, no capture; otherwise just record the status. Returns null when
 * the invoice does not belong to this store/order.
 */
export async function syncInvoice(
  container: MedusaContainer,
  orderId: string,
  invoiceId: string
): Promise<SyncResult> {
  return withOrderLock(orderId, async () => {
    const logger = container.resolve(ContainerRegistrationKeys.LOGGER) as any
    const invoice = await getInvoice(invoiceId)
    if (!belongsTo(invoice, orderId)) {
      logger.warn(`[btcpay] invoice ${invoiceId} does not belong to order ${orderId} — ignored`)
      return null
    }

    const order = await loadOrderForBtcpay(container, orderId)
    if (!order) return null

    const status = mapStatus(invoice)
    const current = getMeta(order)
    const isCurrent = current?.invoice_id === invoice.id

    if (status === "paid") {
      const payment = payablePayment(order)
      if (payment) {
        await capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } })
        logger.info(`[btcpay] order #${order.display_id}: invoice ${invoice.id} settled — payment captured`)
      }
    }

    // A replaced invoice that still got paid becomes the order's invoice
    const adopt = isCurrent || status === "paid" || status === "paid_late"
    if (!adopt) return { order, invoice, status }

    const meta: BtcpayMeta = {
      invoice_id: invoice.id,
      amount: parseNum(invoice.amount),
      created_at:
        current && isCurrent
          ? current.created_at
          : new Date((invoice.createdTime ?? Date.now() / 1000) * 1000).toISOString(),
      status,
      late_notified: isCurrent ? current?.late_notified : undefined,
    }

    if (status === "paid_late" && !meta.late_notified) {
      await notifyPaidLate(container, order, invoice)
      meta.late_notified = true
      logger.warn(`[btcpay] order #${order.display_id}: invoice ${invoice.id} paid late — admin notified`)
    }

    if (
      !current ||
      current.invoice_id !== meta.invoice_id ||
      current.status !== meta.status ||
      !!current.late_notified !== !!meta.late_notified
    ) {
      await saveMeta(container, order, meta)
    }
    return { order, invoice, status }
  })
}

function chainMethod(methods: BtcpayPaymentMethod[]): BtcpayPaymentMethod | null {
  return (
    methods.find((m) => m.paymentMethodId === "BTC-CHAIN" || m.paymentMethodId === "BTC") ??
    methods.find((m) => m.activated) ??
    null
  )
}

export async function toPublicView(
  invoice: BtcpayInvoice,
  status: PublicStatus
): Promise<PublicInvoiceView> {
  // payment details only matter while the customer can still pay
  const method =
    status === "new" || status === "detected"
      ? chainMethod(await getPaymentMethods(invoice.id))
      : null
  return {
    status,
    usd_amount: parseNum(invoice.amount),
    currency: invoice.currency,
    btc_amount: method?.amount ?? null,
    btc_due: method?.due ?? null,
    address: method?.destination ?? null,
    payment_link: method?.paymentLink ?? null,
    expires_at: invoice.expirationTime
      ? new Date(invoice.expirationTime * 1000).toISOString()
      : null,
    checkout_link: invoice.checkoutLink ?? null,
  }
}

export type InvoiceResponse = {
  state: Eligibility
  invoice: PublicInvoiceView | null
}

/** GET: current state of the order's invoice (syncs it — the webhook fallback). */
export async function getOrderInvoice(
  container: MedusaContainer,
  orderId: string
): Promise<InvoiceResponse | null> {
  const order = await loadOrderForBtcpay(container, orderId)
  if (!order) return null
  const meta = getMeta(order)
  if (!meta) return { state: eligibility(order), invoice: null }

  const synced = await syncInvoice(container, orderId, meta.invoice_id)
  if (!synced) return { state: eligibility(order), invoice: null }
  return {
    state: eligibility(synced.order),
    invoice: await toPublicView(synced.invoice, synced.status),
  }
}

/**
 * POST: reuse the order's open invoice when it still matches the amount due,
 * keep a detected / settled / late-paid one, otherwise create a fresh invoice.
 */
export async function getOrCreateOrderInvoice(
  container: MedusaContainer,
  orderId: string
): Promise<InvoiceResponse | null> {
  let order = await loadOrderForBtcpay(container, orderId)
  if (!order) return null

  const meta = getMeta(order)
  if (meta) {
    const synced = await syncInvoice(container, orderId, meta.invoice_id)
    if (synced) {
      order = synced.order
      const keep =
        synced.status === "detected" ||
        synced.status === "paid" ||
        synced.status === "paid_late" ||
        (synced.status === "new" &&
          sameAmount(parseNum(synced.invoice.amount), pendingDifference(order)))
      if (keep) {
        return {
          state: eligibility(order),
          invoice: await toPublicView(synced.invoice, synced.status),
        }
      }
    }
  }

  const state = eligibility(order)
  if (state !== "ok") return { state, invoice: null }

  const invoice = await createInvoice({
    amount: pendingDifference(order),
    currency: order.currency_code,
    metadata: { orderId: order.id, orderNumber: String(order.display_id) },
  })
  await saveMeta(container, order, {
    invoice_id: invoice.id,
    amount: parseNum(invoice.amount),
    status: "new",
    created_at: new Date().toISOString(),
  })
  return { state, invoice: await toPublicView(invoice, mapStatus(invoice)) }
}
