import { Router, type Request } from 'express';
import { isIP } from 'node:net';
import { z } from 'zod';
import { AppError, BadRequestError } from '../lib/errors';
import { parseMoneyToMinorUnits } from '../lib/money';
import { sendCreated, sendPaginated, sendSuccess } from '../lib/response';
import {
  buildVnpayUrl,
  vnpayConfig,
  vnpayReturnUrl,
  VNPAY_WINDOW_MS,
} from '../lib/vnpay';
import {
  dateStringSchema,
  idParamSchema,
  museumIdParamSchema,
  paginationQuerySchema,
  positiveIntSchema,
  uuidSchema,
  type PaginationQuery,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import {
  cancelTicketOrder,
  createTicketOrder,
  getTicketOrderById,
  listAdminMuseumTicketOrders,
  listUserTicketOrders,
  prepareVnpayTicketCheckout,
  redeemTicketOrder,
  type FormattedTicketOrder,
} from '../services/ticket-orders';

export const ticketOrdersRouter = Router();

const createTicketOrderSchema = z
  .object({
    museum_id: uuidSchema,
    visit_date: z.string(),
    time_slot: z.string(),
    items: z.array(
      z
        .object({
          ticket_type_id: uuidSchema,
          quantity: positiveIntSchema,
        })
        .strict()
    ),
  })
  .strict();

type CreateTicketOrderBody = z.infer<typeof createTicketOrderSchema>;

const vnpayTicketBodySchema = createTicketOrderSchema.extend({
  expected_total: z.string().regex(/^[1-9]\d{0,9}(?:\.00)?$/),
});

type VnpayTicketBody = z.infer<typeof vnpayTicketBodySchema>;

function sandboxTicketLink(
  req: Request,
  order: FormattedTicketOrder,
  config: NonNullable<ReturnType<typeof vnpayConfig>>
) {
  const ip = req.ip ?? req.socket.remoteAddress ?? '';
  if (!isIP(ip)) throw new BadRequestError('Cannot determine client address', 'invalid_ip');
  const expiresAt = order.payment_expires_at;
  if (
    !expiresAt ||
    expiresAt <= new Date() ||
    order.payment_status !== 'unpaid' ||
    order.status !== 'pending'
  ) {
    throw new BadRequestError('Payment session is not active', 'vnpay_not_active');
  }
  return buildVnpayUrl(config, {
    orderId: order.id,
    total: order.total_amount,
    ip,
    expiresAt,
    createdAt: new Date(expiresAt.getTime() - VNPAY_WINDOW_MS),
    returnUrl: vnpayReturnUrl(config, '/dat-ve/ket-qua-vnpay'),
  });
}

const adminTicketOrdersQuerySchema = paginationQuerySchema.extend({
  visit_date: dateStringSchema.optional(),
  status: z.enum(['pending', 'confirmed', 'cancelled', 'used']).optional(),
});

type AdminTicketOrdersQuery = z.infer<typeof adminTicketOrdersQuerySchema>;

const redeemBodySchema = z
  .object({
    entry_code: z.string().trim().min(1, 'Entry code is required'),
  })
  .strict();

type RedeemBody = z.infer<typeof redeemBodySchema>;

ticketOrdersRouter.post(
  '/ticket-orders/vnpay-checkout',
  requireAuth,
  validate({ body: vnpayTicketBodySchema }),
  async (req, res) => {
    const config = vnpayConfig();
    if (!config) throw new AppError(503, 'vnpay_unavailable', 'VNPay Sandbox is not configured');
    const ip = req.ip ?? req.socket.remoteAddress ?? '';
    if (!isIP(ip)) throw new BadRequestError('Cannot determine client address', 'invalid_ip');
    const { expected_total, ...orderInput } = getValidated<VnpayTicketBody>(req).body;
    const order = await prepareVnpayTicketCheckout(
      {
        userId: req.auth!.userId,
        userEmail: req.auth!.email ?? null,
        ...orderInput,
      },
      {
        expiresAt: new Date(Date.now() + VNPAY_WINDOW_MS),
        expectedAmount: parseMoneyToMinorUnits(expected_total),
      }
    );
    res.set('Cache-Control', 'no-store');
    sendCreated(res, {
      order_id: order.id,
      payment_url: sandboxTicketLink(req, order, config),
    });
  }
);

ticketOrdersRouter.get(
  '/ticket-orders/:id/vnpay-link',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const config = vnpayConfig();
    if (!config) throw new AppError(503, 'vnpay_unavailable', 'VNPay Sandbox is not configured');
    const { id } = getValidated<unknown, unknown, { id: string }>(req).params;
    const userId = req.auth!.userId;
    const { order } = await getTicketOrderById(userId, id);
    if (order.user_id !== userId || order.payment_method !== 'vnpay_sandbox') {
      throw new AppError(404, 'order_not_found', 'Sandbox order not found');
    }
    res.set('Cache-Control', 'no-store');
    sendSuccess(res, { payment_url: sandboxTicketLink(req, order, config) });
  }
);

ticketOrdersRouter.post(
  '/ticket-orders',
  requireAuth,
  validate({ body: createTicketOrderSchema }),
  async (req, res) => {
    const { body } = getValidated<CreateTicketOrderBody>(req);
    const result = await createTicketOrder({
      userId: req.auth!.userId,
      userEmail: req.auth!.email ?? null,
      museum_id: body.museum_id,
      visit_date: body.visit_date,
      time_slot: body.time_slot,
      items: body.items,
    });
    sendCreated(res, result);
  }
);

ticketOrdersRouter.get(
  '/ticket-orders',
  requireAuth,
  validate({ query: paginationQuerySchema }),
  async (req, res) => {
    const { limit, offset } = getValidated<unknown, PaginationQuery>(req).query;
    const { orders, total } = await listUserTicketOrders(req.auth!.userId, limit, offset);
    sendPaginated(res, orders, { limit, offset, total });
  }
);

ticketOrdersRouter.get(
  '/ticket-orders/:id',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { id } = getValidated<unknown, unknown, { id: string }>(req).params;
    const detail = await getTicketOrderById(req.auth!.userId, id);
    sendSuccess(res, detail);
  }
);

ticketOrdersRouter.post(
  '/ticket-orders/:id/cancel',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { id } = getValidated<unknown, unknown, { id: string }>(req).params;
    const cancelled = await cancelTicketOrder(req.auth!.userId, id);
    sendSuccess(res, cancelled);
  }
);

ticketOrdersRouter.get(
  '/admin/museums/:museumId/ticket-orders',
  requireAuth,
  validate({ params: museumIdParamSchema, query: adminTicketOrdersQuerySchema }),
  async (req, res) => {
    const { museumId } = getValidated<unknown, unknown, { museumId: string }>(req).params;
    const { limit, offset, visit_date, status } = getValidated<unknown, AdminTicketOrdersQuery>(req).query;
    const { orders, total } = await listAdminMuseumTicketOrders(
      req.auth!.userId,
      museumId,
      { limit, offset, visit_date, status }
    );
    sendPaginated(res, orders, { limit, offset, total });
  }
);

ticketOrdersRouter.post(
  '/admin/ticket-orders/redeem',
  requireAuth,
  validate({ body: redeemBodySchema }),
  async (req, res) => {
    const { body } = getValidated<RedeemBody>(req);
    const result = await redeemTicketOrder(req.auth!.userId, body.entry_code);
    sendSuccess(res, result);
  }
);
