import { createHmac, timingSafeEqual } from "crypto"

// Thin client for the BTCPay Server Greenfield API.
// Docs: <BTCPAY_URL>/docs (verified against /swagger/v1/swagger.json).
// API key permissions: btcpay.store.cancreateinvoice + btcpay.store.canviewinvoices.

export type BtcpayInvoiceStatus = "New" | "Processing" | "Expired" | "Invalid" | "Settled"

export type BtcpayInvoice = {
  id: string
  storeId: string
  amount: string
  currency: string
  status: BtcpayInvoiceStatus
  additionalStatus?: string // None | PaidLate | PaidPartial | Marked | Invalid | PaidOver
  checkoutLink?: string
  createdTime?: number // unix seconds
  expirationTime?: number // unix seconds
  metadata?: Record<string, unknown>
}

export type BtcpayPaymentMethod = {
  paymentMethodId: string // e.g. "BTC-CHAIN"
  currency?: string
  destination: string
  paymentLink?: string // BIP21 URI
  rate?: string
  amount: string
  due: string
  totalPaid?: string
  payments?: unknown[]
  activated?: boolean
}

export type CreateInvoiceInput = {
  amount: number
  currency: string
  metadata: Record<string, unknown>
}

// Agreed checkout policy: 60 min rate lock, 1% underpayment tolerance,
// settle after 1 confirmation.
export const INVOICE_CHECKOUT = {
  speedPolicy: "MediumSpeed",
  expirationMinutes: 60,
  paymentTolerance: 1,
} as const

function config() {
  return {
    url: (process.env.BTCPAY_URL ?? "").trim().replace(/\/+$/, ""),
    storeId: (process.env.BTCPAY_STORE_ID ?? "").trim(),
    apiKey: (process.env.BTCPAY_API_KEY ?? "").trim(),
  }
}

export function getStoreId(): string {
  return config().storeId
}

/** BTCPAY_ENABLED=true plus URL / store / key — otherwise the storefront keeps the static address. */
export function isConfigured(): boolean {
  const c = config()
  return process.env.BTCPAY_ENABLED === "true" && !!(c.url && c.storeId && c.apiKey)
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const c = config()
  const res = await fetch(`${c.url}/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `token ${c.apiKey}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    throw new Error(`BTCPay ${method} ${path} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  }
  return (await res.json()) as T
}

export async function createInvoice(input: CreateInvoiceInput): Promise<BtcpayInvoice> {
  return call<BtcpayInvoice>("POST", `/stores/${config().storeId}/invoices`, {
    amount: input.amount.toFixed(2),
    currency: input.currency.toUpperCase(),
    metadata: input.metadata,
    checkout: INVOICE_CHECKOUT,
  })
}

export async function getInvoice(invoiceId: string): Promise<BtcpayInvoice> {
  return call<BtcpayInvoice>("GET", `/invoices/${encodeURIComponent(invoiceId)}`)
}

export async function getPaymentMethods(invoiceId: string): Promise<BtcpayPaymentMethod[]> {
  return call<BtcpayPaymentMethod[]>(
    "GET",
    `/invoices/${encodeURIComponent(invoiceId)}/payment-methods`
  )
}

/**
 * Webhook signature: header `BTCPay-Sig` = "sha256=" + HMAC-SHA256(secret, rawBody) hex.
 */
export function verifyWebhookSignature(rawBody: string, header: string | undefined): boolean {
  const secret = (process.env.BTCPAY_WEBHOOK_SECRET ?? "").trim()
  if (!secret || !header) return false
  const expected = "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")
  const a = Buffer.from(header.trim().toLowerCase())
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
