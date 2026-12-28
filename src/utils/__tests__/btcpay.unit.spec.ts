jest.mock("@medusajs/medusa/core-flows", () => ({
  capturePaymentWorkflow: () => ({ run: captureRun }),
}))

const captureRun = jest.fn(async () => ({}))

import { createHmac } from "crypto"
import { INVOICE_CHECKOUT, verifyWebhookSignature } from "../btcpay-client"
import {
  eligibility,
  getOrCreateOrderInvoice,
  getOrderInvoice,
  mapStatus,
  syncInvoice,
} from "../btcpay-invoice"

const STORE = "store_1"
const CRYPTO = "pp_crypto-manual_crypto-manual"

function makeOrder(opts: {
  pending?: number
  provider?: string
  captured?: boolean
  status?: string
  btcpay?: any
  noPayment?: boolean
}) {
  return {
    id: "order_1",
    display_id: 1500,
    status: opts.status ?? "pending",
    currency_code: "usd",
    metadata: { warehouse_items: ["x"], ...(opts.btcpay ? { btcpay: opts.btcpay } : {}) },
    summary: { pending_difference: opts.pending ?? 512.4 },
    payment_collections: [
      {
        payments: opts.noPayment
          ? []
          : [
              {
                id: "pay_1",
                provider_id: opts.provider ?? CRYPTO,
                amount: 512.4,
                captured_at: opts.captured ? "2026-12-27" : null,
                canceled_at: null,
              },
            ],
      },
    ],
  }
}

function invoice(over: Partial<any> = {}) {
  return {
    id: "inv_1",
    storeId: STORE,
    amount: "512.40",
    currency: "USD",
    status: "New",
    additionalStatus: "None",
    checkoutLink: "https://btcpay/i/inv_1",
    createdTime: 1_800_000_000,
    expirationTime: 1_800_003_600,
    metadata: { orderId: "order_1" },
    ...over,
  }
}

const METHODS = [
  {
    paymentMethodId: "BTC-CHAIN",
    destination: "bc1qaddr",
    paymentLink: "bitcoin:bc1qaddr?amount=0.0054312",
    amount: "0.0054312",
    due: "0.0054312",
    activated: true,
  },
]

// fetch mock: routes by method + path; invoices is the "BTCPay server" state
function mockBtcpay(invoices: Record<string, any>, created?: any) {
  const fetchMock = jest.fn(async (url: string, init: any) => {
    const path = String(url).replace("https://btcpay.test/api/v1", "")
    let body: any
    if (init.method === "POST" && path === `/stores/${STORE}/invoices`) body = created
    else if (path.endsWith("/payment-methods")) body = METHODS
    else body = invoices[path.replace("/invoices/", "")]
    return {
      ok: body !== undefined,
      status: body !== undefined ? 200 : 404,
      json: async () => body,
      text: async () => "not found",
    }
  })
  ;(global as any).fetch = fetchMock
  return fetchMock
}

function makeContainer(order: any) {
  const state = { order }
  const updateOrders = jest.fn(async ([u]: any[]) => {
    state.order = { ...state.order, metadata: u.metadata }
  })
  const createNotifications = jest.fn(async () => ({}))
  const container: any = {
    resolve: (key: string) => {
      if (key === "query") return { graph: jest.fn(async () => ({ data: [state.order] })) }
      if (key === "order") return { updateOrders }
      if (key === "notification") return { createNotifications }
      if (key === "logger") return { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
      throw new Error(`unexpected resolve ${key}`)
    },
  }
  return { container, state, updateOrders, createNotifications }
}

describe("btcpay", () => {
  const OLD_ENV = process.env
  beforeEach(() => {
    process.env = {
      ...OLD_ENV,
      BTCPAY_ENABLED: "true",
      BTCPAY_URL: "https://btcpay.test/",
      BTCPAY_STORE_ID: STORE,
      BTCPAY_API_KEY: "key",
      BTCPAY_WEBHOOK_SECRET: "whsec",
    }
    captureRun.mockClear()
  })
  afterAll(() => {
    process.env = OLD_ENV
  })

  describe("verifyWebhookSignature", () => {
    const body = '{"type":"InvoiceSettled"}'
    const good = "sha256=" + createHmac("sha256", "whsec").update(body).digest("hex")

    it("accepts a valid signature", () => {
      expect(verifyWebhookSignature(body, good)).toBe(true)
    })
    it("rejects a tampered body", () => {
      expect(verifyWebhookSignature(body + " ", good)).toBe(false)
    })
    it("rejects a missing header or a different length", () => {
      expect(verifyWebhookSignature(body, undefined)).toBe(false)
      expect(verifyWebhookSignature(body, "sha256=abc")).toBe(false)
    })
    it("rejects everything without a configured secret", () => {
      process.env.BTCPAY_WEBHOOK_SECRET = ""
      expect(verifyWebhookSignature(body, good)).toBe(false)
    })
  })

  describe("eligibility", () => {
    it.each([
      ["ok", {}],
      ["paid", { pending: 0 }],
      ["canceled", { status: "canceled" }],
      ["unsupported", { provider: "pp_paypal-manual_paypal-manual" }],
      ["unsupported", { noPayment: true }],
      ["ok", { provider: "pp_cash-app_cash-app" }],
    ])("%s for %p", (expected, opts) => {
      expect(eligibility(makeOrder(opts as any))).toBe(expected)
    })
  })

  describe("mapStatus", () => {
    it.each([
      ["New", "None", "new"],
      ["Processing", "None", "detected"],
      ["Settled", "PaidOver", "paid"],
      ["Expired", "None", "expired"],
      ["Expired", "PaidLate", "paid_late"],
      ["Expired", "PaidPartial", "paid_late"],
      ["Invalid", "None", "invalid"],
    ])("%s/%s → %s", (status, additionalStatus, expected) => {
      expect(mapStatus(invoice({ status, additionalStatus }) as any)).toBe(expected)
    })
  })

  describe("getOrCreateOrderInvoice", () => {
    it("creates an invoice for the amount due with the agreed checkout policy", async () => {
      const fetchMock = mockBtcpay({}, invoice())
      const { container, state } = makeContainer(makeOrder({}))

      const res = await getOrCreateOrderInvoice(container, "order_1")

      const [, init] = fetchMock.mock.calls[0] as any
      expect(JSON.parse(init.body)).toEqual({
        amount: "512.40",
        currency: "USD",
        metadata: { orderId: "order_1", orderNumber: "1500" },
        checkout: { speedPolicy: "MediumSpeed", expirationMinutes: 60, paymentTolerance: 1 },
      })
      expect(INVOICE_CHECKOUT.expirationMinutes).toBe(60)
      expect(res?.invoice).toMatchObject({
        status: "new",
        usd_amount: 512.4,
        btc_amount: "0.0054312",
        address: "bc1qaddr",
        payment_link: "bitcoin:bc1qaddr?amount=0.0054312",
      })
      // other metadata keys survive
      expect(state.order.metadata).toMatchObject({
        warehouse_items: ["x"],
        btcpay: { invoice_id: "inv_1", status: "new" },
      })
    })

    it("reuses an open invoice for the same amount", async () => {
      const fetchMock = mockBtcpay({ inv_1: invoice() })
      const { container } = makeContainer(
        makeOrder({ btcpay: { invoice_id: "inv_1", amount: 512.4, status: "new", created_at: "x" } })
      )
      const res = await getOrCreateOrderInvoice(container, "order_1")
      expect(res?.invoice?.status).toBe("new")
      expect(fetchMock.mock.calls.some(([, i]: any) => i.method === "POST")).toBe(false)
    })

    it.each([
      ["an expired invoice", invoice({ status: "Expired" })],
      ["a changed amount", invoice({ amount: "400.00" })],
    ])("creates a new invoice after %s", async (_label, existing) => {
      const fetchMock = mockBtcpay({ inv_1: existing }, invoice({ id: "inv_2" }))
      const { container, state } = makeContainer(
        makeOrder({ btcpay: { invoice_id: "inv_1", amount: 512.4, status: "new", created_at: "x" } })
      )
      await getOrCreateOrderInvoice(container, "order_1")
      expect(fetchMock.mock.calls.some(([, i]: any) => i.method === "POST")).toBe(true)
      expect(state.order.metadata.btcpay.invoice_id).toBe("inv_2")
    })

    it("never creates an invoice for a non-eligible order", async () => {
      const fetchMock = mockBtcpay({})
      const { container } = makeContainer(makeOrder({ provider: "pp_paypal-manual_paypal-manual" }))
      const res = await getOrCreateOrderInvoice(container, "order_1")
      expect(res).toEqual({ state: "unsupported", invoice: null })
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe("syncInvoice", () => {
    const META = { invoice_id: "inv_1", amount: 512.4, status: "new", created_at: "x" }

    it("captures a settled invoice exactly once", async () => {
      mockBtcpay({ inv_1: invoice({ status: "Settled" }) })
      const { container, state } = makeContainer(makeOrder({ btcpay: META }))

      const res = await syncInvoice(container, "order_1", "inv_1")
      expect(res?.status).toBe("paid")
      expect(captureRun).toHaveBeenCalledTimes(1)
      expect(captureRun).toHaveBeenCalledWith({ input: { payment_id: "pay_1" } })
      expect(state.order.metadata.btcpay.status).toBe("paid")

      // the payment is now captured — a redelivered webhook does nothing
      state.order = makeOrder({ captured: true, pending: 0, btcpay: state.order.metadata.btcpay })
      await syncInvoice(container, "order_1", "inv_1")
      expect(captureRun).toHaveBeenCalledTimes(1)
    })

    it("serializes concurrent webhook + polling for the same order", async () => {
      mockBtcpay({ inv_1: invoice({ status: "Settled" }) })
      const { container, state } = makeContainer(makeOrder({ btcpay: META }))
      captureRun.mockImplementationOnce(async () => {
        state.order = { ...state.order, payment_collections: makeOrder({ captured: true }).payment_collections }
        return {}
      })
      await Promise.all([
        syncInvoice(container, "order_1", "inv_1"),
        syncInvoice(container, "order_1", "inv_1"),
      ])
      expect(captureRun).toHaveBeenCalledTimes(1)
    })

    it.each([
      ["another store", { storeId: "store_other" }],
      ["another order", { metadata: { orderId: "order_other" } }],
    ])("ignores an invoice from %s", async (_label, over) => {
      mockBtcpay({ inv_1: invoice({ status: "Settled", ...over }) })
      const { container, updateOrders } = makeContainer(makeOrder({ btcpay: META }))
      expect(await syncInvoice(container, "order_1", "inv_1")).toBeNull()
      expect(captureRun).not.toHaveBeenCalled()
      expect(updateOrders).not.toHaveBeenCalled()
    })

    it("records a detected payment without capturing", async () => {
      mockBtcpay({ inv_1: invoice({ status: "Processing" }) })
      const { container, state } = makeContainer(makeOrder({ btcpay: META }))
      await syncInvoice(container, "order_1", "inv_1")
      expect(captureRun).not.toHaveBeenCalled()
      expect(state.order.metadata.btcpay.status).toBe("detected")
    })

    it("paid late: no capture, admin notified once", async () => {
      mockBtcpay({ inv_1: invoice({ status: "Expired", additionalStatus: "PaidLate" }) })
      const { container, state, createNotifications } = makeContainer(makeOrder({ btcpay: META }))

      await syncInvoice(container, "order_1", "inv_1")
      await syncInvoice(container, "order_1", "inv_1")

      expect(captureRun).not.toHaveBeenCalled()
      expect(createNotifications).toHaveBeenCalledTimes(1)
      expect(createNotifications).toHaveBeenCalledWith(
        expect.objectContaining({ channel: "feed", template: "admin-ui" })
      )
      expect(state.order.metadata.btcpay).toMatchObject({ status: "paid_late", late_notified: true })
    })

    it("a replaced invoice that still gets settled is captured and adopted", async () => {
      mockBtcpay({ inv_old: invoice({ id: "inv_old", status: "Settled" }) })
      const { container, state } = makeContainer(makeOrder({ btcpay: META }))
      await syncInvoice(container, "order_1", "inv_old")
      expect(captureRun).toHaveBeenCalledTimes(1)
      expect(state.order.metadata.btcpay.invoice_id).toBe("inv_old")
    })
  })

  describe("getOrderInvoice", () => {
    it("returns the state without an invoice when none was created", async () => {
      const fetchMock = mockBtcpay({})
      const { container } = makeContainer(makeOrder({}))
      expect(await getOrderInvoice(container, "order_1")).toEqual({ state: "ok", invoice: null })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("polling picks up a settled invoice the webhook missed", async () => {
      mockBtcpay({ inv_1: invoice({ status: "Settled" }) })
      const { container } = makeContainer(
        makeOrder({ btcpay: { invoice_id: "inv_1", amount: 512.4, status: "new", created_at: "x" } })
      )
      const res = await getOrderInvoice(container, "order_1")
      expect(captureRun).toHaveBeenCalledTimes(1)
      expect(res?.invoice?.status).toBe("paid")
      expect(res?.invoice?.address).toBeNull()
    })
  })
})
