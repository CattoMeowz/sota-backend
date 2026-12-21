import { Router, type Request } from 'express';
import { isIP } from 'node:net';
import { z } from 'zod';
import { sendCreated, sendPaginated, sendSuccess } from '../lib/response';
import {
  idParamSchema,
  museumIdParamSchema,
  paginationQuerySchema,
  uuidSchema,
  type PaginationQuery,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { AppError, BadRequestError } from '../lib/errors';
import { parseMoneyToMinorUnits } from '../lib/money';
import { buildVnpayUrl, verifyVnpayIpn, vnpayConfig, VNPAY_WINDOW_MS } from '../lib/vnpay';
import { getValidated, validate } from '../middleware/validate';
import {
  cancelShopOrder,
  checkoutCart,
  getShopOrderById,
  listAdminMuseumShopOrders,
  listUserShopOrders,
  updateShopOrderFulfillment,
  applyVnpayIpn,
  prepareVnpayCheckout,
  type FormattedShopOrder,
} from '../services/shop-orders';
import { applyTicketVnpayIpn } from '../services/ticket-orders';

export const shopOrdersRouter = Router();

const checkoutParamsSchema = z
  .object({
    cartId: uuidSchema,
  })
  .strict();

const checkoutBodySchema = z
  .object({
    shipping_name: z.string().trim().min(1, 'shipping_name is required'),
    shipping_phone: z.string().trim().min(1, 'shipping_phone is required'),
    shipping_address: z.string().trim().min(1, 'shipping_address is required'),
    shipping_city: z.string().trim().min(1).optional().nullable(),
  })
  .strict();

type CheckoutParams = z.infer<typeof checkoutParamsSchema>;
type CheckoutBody = z.infer<typeof checkoutBodySchema>;
const vnpayBodySchema = checkoutBodySchema.extend({
  expected_total: z.string().regex(/^[1-9]\d{0,9}(?:\.00)?$/),
});
type VnpayBody = z.infer<typeof vnpayBodySchema>;

function sandboxLink(req: Request, order: FormattedShopOrder, config: NonNullable<ReturnType<typeof vnpayConfig>>) {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  if (!isIP(ip)) throw new BadRequestError('Cannot determine client address', 'invalid_ip');
  const expiresAt = order.payment_expires_at;
  if (!expiresAt || expiresAt <= new Date() || order.payment_status !== 'unpaid') {
    throw new BadRequestError('Payment session is not active', 'vnpay_not_active');
  }
  return buildVnpayUrl(config, {
    orderId: order.id, total: order.total_amount, ip, expiresAt,
    createdAt: new Date(expiresAt.getTime() - VNPAY_WINDOW_MS),
  });
}

const adminShopOrdersQuerySchema = paginationQuerySchema.extend({
  status: z
    .enum(['pending', 'confirmed', 'shipped', 'completed', 'cancelled'])
    .optional(),
});

type AdminShopOrdersQuery = z.infer<typeof adminShopOrdersQuerySchema>;

const fulfillmentBodySchema = z
  .object({
    status: z.enum(['shipped', 'completed']),
  })
  .strict();

type FulfillmentBody = z.infer<typeof fulfillmentBodySchema>;

shopOrdersRouter.post(
  '/carts/:cartId/checkout',
  requireAuth,
  validate({ params: checkoutParamsSchema, body: checkoutBodySchema }),
  async (req, res) => {
    const { params, body } = getValidated<CheckoutBody, unknown, CheckoutParams>(req);
    const result = await checkoutCart({
      cartId: params.cartId,
      userId: req.auth!.userId,
      userEmail: req.auth!.email ?? null,
      shipping_name: body.shipping_name,
      shipping_phone: body.shipping_phone,
      shipping_address: body.shipping_address,
      shipping_city: body.shipping_city,
    });
    sendCreated(res, result);
  }
);

shopOrdersRouter.post(
  '/carts/:cartId/vnpay-checkout',
  requireAuth,
  validate({ params: checkoutParamsSchema, body: vnpayBodySchema }),
  async (req, res) => {
    const config = vnpayConfig();
    if (!config) throw new AppError(503, 'vnpay_unavailable', 'VNPay Sandbox is not configured');
    const { params, body: { expected_total, ...shipping } } = getValidated<VnpayBody, unknown, CheckoutParams>(req);
    const ip = req.ip ?? req.socket.remoteAddress ?? '';
    if (!isIP(ip)) throw new BadRequestError('Cannot determine client address', 'invalid_ip');
    const order = await prepareVnpayCheckout({
      cartId: params.cartId, userId: req.auth!.userId, userEmail: req.auth!.email ?? null, ...shipping,
    }, {
      expiresAt: new Date(Date.now() + VNPAY_WINDOW_MS),
      expectedAmount: parseMoneyToMinorUnits(expected_total),
    });
    res.set('Cache-Control', 'no-store');
    sendCreated(res, {
      order_id: order.id,
      payment_url: sandboxLink(req, order, config),
    });
  },
);

shopOrdersRouter.get(
  '/shop-orders/:id/vnpay-link',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const config = vnpayConfig();
    if (!config) throw new AppError(503, 'vnpay_unavailable', 'VNPay Sandbox is not configured');
    const { id } = getValidated<unknown, unknown, { id: string }>(req).params;
    const userId = req.auth!.userId;
    const { order } = await getShopOrderById(userId, id);
    if (order.user_id !== userId || order.payment_method !== 'vnpay_sandbox') {
      throw new AppError(404, 'order_not_found', 'Sandbox order not found');
    }
    res.set('Cache-Control', 'no-store');
    sendSuccess(res, { payment_url: sandboxLink(req, order, config) });
  },
);

shopOrdersRouter.get('/payments/vnpay/ipn', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const config = vnpayConfig();
  if (!config) return res.json({ RspCode: '99', Message: 'Unavailable' });
  const event = verifyVnpayIpn(req.query, config);
  if (!event) return res.json({ RspCode: '97', Message: 'Invalid signature or payload' });
  try {
    let code = await applyVnpayIpn(event);
    if (code === '01') code = await applyTicketVnpayIpn(event);
    return res.json({ RspCode: code, Message: code === '00' ? 'Confirm Success' : 'Order not updated' });
  } catch {
    return res.json({ RspCode: '99', Message: 'Unable to update order' });
  }
});

shopOrdersRouter.get(
  '/shop-orders',
  requireAuth,
  validate({ query: paginationQuerySchema }),
  async (req, res) => {
    const { limit, offset } = getValidated<unknown, PaginationQuery>(req).query;
    const { orders, total } = await listUserShopOrders(
      req.auth!.userId,
      limit,
      offset
    );
    sendPaginated(res, orders, { limit, offset, total });
  }
);

shopOrdersRouter.get(
  '/shop-orders/:id',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { id } = getValidated<unknown, unknown, { id: string }>(req).params;
    const detail = await getShopOrderById(req.auth!.userId, id);
    sendSuccess(res, detail);
  }
);

shopOrdersRouter.post(
  '/shop-orders/:id/cancel',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { id } = getValidated<unknown, unknown, { id: string }>(req).params;
    const cancelled = await cancelShopOrder(req.auth!.userId, id);
    sendSuccess(res, cancelled);
  }
);

shopOrdersRouter.get(
  '/admin/museums/:museumId/shop-orders',
  requireAuth,
  validate({ params: museumIdParamSchema, query: adminShopOrdersQuerySchema }),
  async (req, res) => {
    const { museumId } = getValidated<unknown, unknown, { museumId: string }>(
      req
    ).params;
    const { limit, offset, status } = getValidated<
      unknown,
      AdminShopOrdersQuery
    >(req).query;
    const { orders, total } = await listAdminMuseumShopOrders(
      req.auth!.userId,
      museumId,
      { limit, offset, status }
    );
    sendPaginated(res, orders, { limit, offset, total });
  }
);

shopOrdersRouter.patch(
  '/admin/shop-orders/:id/fulfillment',
  requireAuth,
  validate({ params: idParamSchema, body: fulfillmentBodySchema }),
  async (req, res) => {
    const { id } = getValidated<FulfillmentBody, unknown, { id: string }>(
      req
    ).params;
    const { body } = getValidated<FulfillmentBody>(req);
    const updated = await updateShopOrderFulfillment(
      req.auth!.userId,
      id,
      body.status
    );
    sendSuccess(res, updated);
  }
);
