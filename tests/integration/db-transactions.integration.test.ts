import { createHmac } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTodayVN, shiftVnDate } from '../../src/lib/timezone';
import {
  assignMuseumAdmin,
  grantRole,
  initIntegrationContext,
  resetTestDatabase,
  seedArtifact,
  seedAuthUser,
  seedMediaAsset,
  seedMuseum,
  seedProduct,
  seedPublicUser,
  seedTicketType,
  teardownIntegrationContext,
  type IntegrationContext,
} from './helpers';

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL?.trim());

describe.skipIf(!hasTestDb)('Postgres Integration — Auth/RBAC & Transactions', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await initIntegrationContext();
  });

  beforeEach(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationContext();
  });

  describe('Group 1: Auth provisioning, RBAC & immediate museum_admins revocation', () => {
    it('idempotently provisions public.users + normal_user on first auth request and enforces RBAC', async () => {
      const anonRes = await request(ctx.app).get('/api/v1/me');
      expect(anonRes.status).toBe(401);

      const user = await seedAuthUser({ email: 'visitor@test.local' });

      const firstMe = await request(ctx.app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`);
      expect(firstMe.status).toBe(200);
      expect(firstMe.body.data).toMatchObject({
        id: user.id,
        roles: ['normal_user'],
        managed_museums: [],
      });

      // Second request remains idempotent without duplicate role errors
      const secondMe = await request(ctx.app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${user.token}`);
      expect(secondMe.status).toBe(200);
      expect(secondMe.body.data.roles).toEqual(['normal_user']);

      const forbiddenUsers = await request(ctx.app)
        .get('/api/v1/admin/users')
        .set('Authorization', `Bearer ${user.token}`);
      expect(forbiddenUsers.status).toBe(403);

      await grantRole(user.id, 'super_admin');
      const superAdminUsers = await request(ctx.app)
        .get('/api/v1/admin/users')
        .set('Authorization', `Bearer ${user.token}`);
      expect(superAdminUsers.status).toBe(200);
      expect(superAdminUsers.body.data).toHaveLength(1);
    });

    it('revokes museum admin access immediately on the next HTTP request', async () => {
      const admin = await seedAuthUser({ email: 'admin@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      await assignMuseumAdmin(museum.id, admin.id, 'active');

      const allowedRes = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museum.id}/ticket-orders`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(allowedRes.status).toBe(200);

      await ctx.db
        .update(ctx.schema.museumAdmins)
        .set({ status: 'revoked', revokedAt: new Date() })
        .where(eq(ctx.schema.museumAdmins.userId, admin.id));

      const revokedRes = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museum.id}/ticket-orders`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(revokedRes.status).toBe(403);
      expect(revokedRes.body.error.code).toBe('not_museum_admin');
    });
  });

  describe('Group 2: Ticket orders transaction, generated line_total, TKT-seq & VN dates', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      // Noon in Asia/Ho_Chi_Minh (12:00+07:00) so VN calendar date never crosses midnight mid-test
      vi.setSystemTime(new Date('2026-06-15T05:00:00.000Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('creates ticket order, generated line_total items, and TKT-<seq> invoice atomically', async () => {
      const buyer = await seedAuthUser({ email: 'buyer@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      const adultTicket = await seedTicketType(museum.id, {
        name: 'Adult Pass',
        price: '120000.00',
      });
      const childTicket = await seedTicketType(museum.id, {
        name: 'Child Pass',
        price: '50000.00',
      });
      const todayVN = getTodayVN();

      const createRes = await request(ctx.app)
        .post('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          museum_id: museum.id,
          visit_date: todayVN,
          time_slot: '09:00-11:00',
          items: [
            { ticket_type_id: adultTicket.id, quantity: 2 },
            { ticket_type_id: childTicket.id, quantity: 3 },
          ],
        });

      expect(createRes.status).toBe(201);
      const { order, items, invoice } = createRes.body.data;
      expect(order.status).toBe('confirmed');
      expect(order.payment_status).toBe('paid');
      expect(order.total_amount).toBe('390000.00');
      expect(order.entry_code).toBeTruthy();
      expect(invoice.invoice_number).toBe('TKT-1');
      expect(invoice.total_amount).toBe('390000.00');

      const adultItem = items.find((i: any) => i.ticket_type_id === adultTicket.id);
      const childItem = items.find((i: any) => i.ticket_type_id === childTicket.id);
      expect(adultItem).toMatchObject({ ticket_type_name: 'Adult Pass', line_total: '240000.00' });
      expect(childItem).toMatchObject({ ticket_type_name: 'Child Pass', line_total: '150000.00' });

      const dbItems = await ctx.db
        .select()
        .from(ctx.schema.ticketOrderItems)
        .where(eq(ctx.schema.ticketOrderItems.ticketOrderId, order.id));
      expect(dbItems).toHaveLength(2);
      expect(dbItems.find((i) => i.ticketTypeId === adultTicket.id)?.lineTotal).toBe('240000.00');

      const listRes = await request(ctx.app)
        .get('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.data[0].invoice.invoice_number).toBe('TKT-1');
      expect(listRes.body.data[0].items).toHaveLength(2);
    });

    it('enforces Asia/Ho_Chi_Minh date rules for past bookings, cancellation, and one-time redeem', async () => {
      const buyer = await seedAuthUser({ email: 'vn-buyer@test.local' });
      const admin = await seedAuthUser({ email: 'gate-admin@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      await assignMuseumAdmin(museum.id, admin.id, 'active');
      const ticket = await seedTicketType(museum.id, { price: '80000.00' });

      const todayVN = getTodayVN();
      const yesterdayVN = shiftVnDate(todayVN, -1);
      const tomorrowVN = shiftVnDate(todayVN, 1);

      const pastRes = await request(ctx.app)
        .post('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          museum_id: museum.id,
          visit_date: yesterdayVN,
          time_slot: '14:00-16:00',
          items: [{ ticket_type_id: ticket.id, quantity: 1 }],
        });
      expect(pastRes.status).toBe(400);
      expect(pastRes.body.error.code).toBe('invalid_visit_date');

      const todayOrderRes = await request(ctx.app)
        .post('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          museum_id: museum.id,
          visit_date: todayVN,
          time_slot: '09:00-11:00',
          items: [{ ticket_type_id: ticket.id, quantity: 1 }],
        });
      expect(todayOrderRes.status).toBe(201);
      const todayOrder = todayOrderRes.body.data.order;

      const futureOrderRes = await request(ctx.app)
        .post('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          museum_id: museum.id,
          visit_date: tomorrowVN,
          time_slot: '11:00-13:00',
          items: [{ ticket_type_id: ticket.id, quantity: 1 }],
        });
      expect(futureOrderRes.status).toBe(201);
      const futureOrder = futureOrderRes.body.data.order;
      expect(futureOrderRes.body.data.invoice.invoice_number).toBe('TKT-2');

      const wrongDateRedeem = await request(ctx.app)
        .post('/api/v1/admin/ticket-orders/redeem')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ entry_code: futureOrder.entry_code });
      expect(wrongDateRedeem.status).toBe(400);
      expect(wrongDateRedeem.body.error.code).toBe('wrong_visit_date');

      const cancelFuture = await request(ctx.app)
        .post(`/api/v1/ticket-orders/${futureOrder.id}/cancel`)
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(cancelFuture.status).toBe(200);
      expect(cancelFuture.body.data.status).toBe('cancelled');

      const cancelToday = await request(ctx.app)
        .post(`/api/v1/ticket-orders/${todayOrder.id}/cancel`)
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(cancelToday.status).toBe(400);
      expect(cancelToday.body.error.code).toBe('visit_date_passed');

      const firstRedeem = await request(ctx.app)
        .post('/api/v1/admin/ticket-orders/redeem')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ entry_code: todayOrder.entry_code });
      expect(firstRedeem.status).toBe(200);
      expect(firstRedeem.body.data).toEqual({ ok: true });

      const secondRedeem = await request(ctx.app)
        .post('/api/v1/admin/ticket-orders/redeem')
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ entry_code: todayOrder.entry_code });
      expect(secondRedeem.status).toBe(400);
      expect(secondRedeem.body.error.code).toBe('already_used');
    });

    it('rolls back ticket_orders and ticket_order_items when invoice insert fails mid-transaction', async () => {
      const buyer = await seedAuthUser({ email: 'rollback-buyer@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      const ticket = await seedTicketType(museum.id, { price: '100000.00' });
      const todayVN = getTodayVN();

      const firstOrder = await request(ctx.app)
        .post('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          museum_id: museum.id,
          visit_date: todayVN,
          time_slot: '09:00-11:00',
          items: [{ ticket_type_id: ticket.id, quantity: 1 }],
        });
      expect(firstOrder.status).toBe(201);
      expect(firstOrder.body.data.invoice.invoice_number).toBe('TKT-1');

      // Rewind invoice_seq so the next transaction inserts order+items and fails on TKT-1 unique constraint
      await ctx.db.execute(sql`ALTER SEQUENCE public.invoice_seq RESTART WITH 1`);

      const failedOrder = await request(ctx.app)
        .post('/api/v1/ticket-orders')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          museum_id: museum.id,
          visit_date: todayVN,
          time_slot: '11:00-13:00',
          items: [{ ticket_type_id: ticket.id, quantity: 2 }],
        });
      expect(failedOrder.status).toBe(409);
      expect(failedOrder.body.error.code).toBe('conflict');

      const orders = await ctx.db.select().from(ctx.schema.ticketOrders);
      const items = await ctx.db.select().from(ctx.schema.ticketOrderItems);
      const invoices = await ctx.db.select().from(ctx.schema.ticketInvoices);
      expect(orders).toHaveLength(1);
      expect(orders[0].id).toBe(firstOrder.body.data.order.id);
      expect(items).toHaveLength(1);
      expect(invoices).toHaveLength(1);
    });

    it('handles VNPay ticket checkout, IPN confirmation, non-cancellable paid orders, and lazy expiry on lists', async () => {
      const secret = 'pg-integration-vnpay-secret';
      const merchant = 'PGINT001';
      vi.stubEnv('VNPAY_SANDBOX_TMN_CODE', merchant);
      vi.stubEnv('VNPAY_SANDBOX_HASH_SECRET', secret);
      vi.stubEnv('VNPAY_SANDBOX_RETURN_URL', 'https://frontend.example/gio-hang/ket-qua-vnpay');

      try {
        const admin = await seedAuthUser({ email: 'vnpay-ticket-admin@test.local' });
        const buyer = await seedAuthUser({ email: 'vnpay-ticket-buyer@test.local' });
        const museum = await seedMuseum({ status: 'published' });
        await assignMuseumAdmin(museum.id, admin.id, 'active');
        const paidTicket = await seedTicketType(museum.id, { price: '100000.00' });
        const visitDate = shiftVnDate(getTodayVN(), 2);

        const checkout = await request(ctx.app)
          .post('/api/v1/ticket-orders/vnpay-checkout')
          .set('Authorization', `Bearer ${buyer.token}`)
          .send({
            museum_id: museum.id,
            visit_date: visitDate,
            time_slot: '09:00-11:00',
            items: [{ ticket_type_id: paidTicket.id, quantity: 2 }],
            expected_total: '200000.00',
          });
        expect(checkout.status).toBe(201);
        const orderId = checkout.body.data.order_id as string;

        const fields: Record<string, string> = {
          vnp_Amount: '20000000',
          vnp_ResponseCode: '00',
          vnp_TransactionStatus: '00',
          vnp_TmnCode: merchant,
          vnp_TxnRef: orderId.replaceAll('-', ''),
          vnp_TransactionNo: '99887766',
        };
        const plain = Object.keys(fields)
          .sort()
          .map((key) => `${key}=${fields[key]}`)
          .join('&');
        fields.vnp_SecureHash = createHmac('sha512', secret).update(plain).digest('hex');

        const ipnRes = await request(ctx.app).get('/api/v1/payments/vnpay/ipn').query(fields);
        expect(ipnRes.status).toBe(200);
        expect(ipnRes.body.RspCode).toBe('00');

        const cancelPaid = await request(ctx.app)
          .post(`/api/v1/ticket-orders/${orderId}/cancel`)
          .set('Authorization', `Bearer ${buyer.token}`);
        expect(cancelPaid.status).toBe(400);
        expect(cancelPaid.body.error.code).toBe('order_not_cancellable');

        const [confirmedOrder] = await ctx.db
          .select()
          .from(ctx.schema.ticketOrders)
          .where(eq(ctx.schema.ticketOrders.id, orderId));
        expect(confirmedOrder.status).toBe('confirmed');
        expect(confirmedOrder.paymentStatus).toBe('paid');
        expect(confirmedOrder.entryCode).toBeTruthy();

        const invoices = await ctx.db
          .select()
          .from(ctx.schema.ticketInvoices)
          .where(eq(ctx.schema.ticketInvoices.ticketOrderId, orderId));
        expect(invoices).toHaveLength(1);
        expect(invoices[0].invoiceNumber).toMatch(/^TKT-\d+$/);

        const expiringCheckout = await request(ctx.app)
          .post('/api/v1/ticket-orders/vnpay-checkout')
          .set('Authorization', `Bearer ${buyer.token}`)
          .send({
            museum_id: museum.id,
            visit_date: visitDate,
            time_slot: '11:00-13:00',
            items: [{ ticket_type_id: paidTicket.id, quantity: 1 }],
            expected_total: '100000.00',
          });
        expect(expiringCheckout.status).toBe(201);
        const expiringOrderId = expiringCheckout.body.data.order_id as string;

        await ctx.db
          .update(ctx.schema.ticketOrders)
          .set({ vnpayExpiresAt: new Date(Date.now() - 60_000) })
          .where(eq(ctx.schema.ticketOrders.id, expiringOrderId));

        const adminPending = await request(ctx.app)
          .get(`/api/v1/admin/museums/${museum.id}/ticket-orders?status=pending`)
          .set('Authorization', `Bearer ${admin.token}`);
        expect(adminPending.status).toBe(200);
        expect(adminPending.body.pagination.total).toBe(0);

        const userList = await request(ctx.app)
          .get('/api/v1/ticket-orders')
          .set('Authorization', `Bearer ${buyer.token}`);
        expect(userList.status).toBe(200);
        const expiredRow = userList.body.data.find((o: any) => o.id === expiringOrderId);
        expect(expiredRow).toMatchObject({ status: 'cancelled', payment_status: 'failed' });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('Group 3: Shop checkout FOR UPDATE, generated total_amount, SHP-seq & stock rollback', () => {
    it('checks out cart atomically, decrements stock, generates SHP-<seq>, and restores stock on cancel', async () => {
      const buyer = await seedAuthUser({ email: 'shopper@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      const prodA = await seedProduct(museum.id, { price: '120000.00', stockQuantity: 5 });
      const prodB = await seedProduct(museum.id, { price: '45000.00', stockQuantity: 3 });

      const cartRes = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ museum_id: museum.id });
      expect(cartRes.status).toBe(201);
      const cartId = cartRes.body.data.id;

      const addA = await request(ctx.app)
        .post(`/api/v1/carts/${cartId}/items`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ product_id: prodA.id, quantity: 2 });
      expect(addA.status).toBe(201);

      const addB = await request(ctx.app)
        .post(`/api/v1/carts/${cartId}/items`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ product_id: prodB.id, quantity: 1 });
      expect(addB.status).toBe(201);

      const checkoutRes = await request(ctx.app)
        .post(`/api/v1/carts/${cartId}/checkout`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          shipping_name: 'Nguyen Van A',
          shipping_phone: '0901234567',
          shipping_address: '123 Le Loi',
          shipping_city: 'Ho Chi Minh',
        });

      expect(checkoutRes.status).toBe(201);
      const { order, items, invoice } = checkoutRes.body.data;
      expect(order.status).toBe('confirmed');
      expect(order.payment_status).toBe('paid');
      expect(order.subtotal).toBe('285000.00');
      expect(order.shipping_fee).toBe('30000.00');
      expect(order.total_amount).toBe('315000.00');
      expect(invoice.invoice_number).toBe('SHP-1');
      expect(invoice.total_amount).toBe('315000.00');
      expect(items).toHaveLength(2);

      const [dbCart] = await ctx.db
        .select()
        .from(ctx.schema.carts)
        .where(eq(ctx.schema.carts.id, cartId));
      expect(dbCart.status).toBe('converted');

      const [dbProdA] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodA.id));
      const [dbProdB] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodB.id));
      expect(dbProdA.stockQuantity).toBe(3);
      expect(dbProdB.stockQuantity).toBe(2);

      const cancelRes = await request(ctx.app)
        .post(`/api/v1/shop-orders/${order.id}/cancel`)
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.data.status).toBe('cancelled');

      const [restoredA] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodA.id));
      const [restoredB] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodB.id));
      expect(restoredA.stockQuantity).toBe(5);
      expect(restoredB.stockQuantity).toBe(3);

      const repeatCancel = await request(ctx.app)
        .post(`/api/v1/shop-orders/${order.id}/cancel`)
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(repeatCancel.status).toBe(400);
      expect(repeatCancel.body.error.code).toBe('order_not_cancellable');
    });

    it('rolls back entire transaction when out of stock and serializes concurrent FOR UPDATE checkouts', async () => {
      const buyer1 = await seedAuthUser({ email: 'race1@test.local' });
      const buyer2 = await seedAuthUser({ email: 'race2@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      const plentyProd = await seedProduct(museum.id, { price: '50000.00', stockQuantity: 5 });
      const scarceProd = await seedProduct(museum.id, { price: '70000.00', stockQuantity: 1 });

      // Part A: second item exceeds stock -> full rollback, cart remains active
      const failCartRes = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer1.token}`)
        .send({ museum_id: museum.id });
      expect(failCartRes.status).toBe(201);
      const failCartId = failCartRes.body.data.id;

      const addFailA = await request(ctx.app)
        .post(`/api/v1/carts/${failCartId}/items`)
        .set('Authorization', `Bearer ${buyer1.token}`)
        .send({ product_id: plentyProd.id, quantity: 2 });
      expect(addFailA.status).toBe(201);
      const addFailB = await request(ctx.app)
        .post(`/api/v1/carts/${failCartId}/items`)
        .set('Authorization', `Bearer ${buyer1.token}`)
        .send({ product_id: scarceProd.id, quantity: 2 });
      expect(addFailB.status).toBe(201);

      const oosCheckout = await request(ctx.app)
        .post(`/api/v1/carts/${failCartId}/checkout`)
        .set('Authorization', `Bearer ${buyer1.token}`)
        .send({
          shipping_name: 'Buyer One',
          shipping_phone: '0900000001',
          shipping_address: '100 Main St',
        });
      expect(oosCheckout.status).toBe(400);
      expect(oosCheckout.body.error.code).toBe('out_of_stock');

      const [plentyAfterOos] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, plentyProd.id));
      expect(plentyAfterOos.stockQuantity).toBe(5);
      expect(await ctx.db.select().from(ctx.schema.shopOrders)).toHaveLength(0);

      // Part B: adjust cart 1 to qty=1, create cart 2 with qty=1, race concurrently
      const cart1Items = await ctx.db
        .select()
        .from(ctx.schema.cartItems)
        .where(eq(ctx.schema.cartItems.cartId, failCartId));
      const scarceCartItem = cart1Items.find((i) => i.productId === scarceProd.id)!;
      const patchQty = await request(ctx.app)
        .patch(`/api/v1/carts/${failCartId}/items/${scarceCartItem.id}`)
        .set('Authorization', `Bearer ${buyer1.token}`)
        .send({ quantity: 1 });
      expect(patchQty.status).toBe(200);

      const cart2Res = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer2.token}`)
        .send({ museum_id: museum.id });
      expect(cart2Res.status).toBe(201);
      const cart2Id = cart2Res.body.data.id;
      const addCart2Plenty = await request(ctx.app)
        .post(`/api/v1/carts/${cart2Id}/items`)
        .set('Authorization', `Bearer ${buyer2.token}`)
        .send({ product_id: plentyProd.id, quantity: 1 });
      expect(addCart2Plenty.status).toBe(201);
      const addCart2Scarce = await request(ctx.app)
        .post(`/api/v1/carts/${cart2Id}/items`)
        .set('Authorization', `Bearer ${buyer2.token}`)
        .send({ product_id: scarceProd.id, quantity: 1 });
      expect(addCart2Scarce.status).toBe(201);

      // Hold FOR UPDATE on the target products until both checkouts are blocked in Postgres
      let markLockHeld!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        markLockHeld = resolve;
      });
      let releaseHolder!: () => void;
      const holderReleased = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });

      const holderPromise = ctx.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM public.souvenir_products WHERE id IN (${plentyProd.id}::uuid, ${scarceProd.id}::uuid) ORDER BY id FOR UPDATE`
        );
        markLockHeld();
        await holderReleased;
      });

      let res1: request.Response;
      let res2: request.Response;
      let racePromise: Promise<[request.Response, request.Response]> | undefined;
      try {
        await lockHeld;

        // Launch Supertest thenables before polling so both HTTP requests block on Postgres FOR UPDATE
        racePromise = Promise.all([
          request(ctx.app)
            .post(`/api/v1/carts/${failCartId}/checkout`)
            .set('Authorization', `Bearer ${buyer1.token}`)
            .send({
              shipping_name: 'Buyer One',
              shipping_phone: '0900000001',
              shipping_address: '100 Main St',
            }),
          request(ctx.app)
            .post(`/api/v1/carts/${cart2Id}/checkout`)
            .set('Authorization', `Bearer ${buyer2.token}`)
            .send({
              shipping_name: 'Buyer Two',
              shipping_phone: '0900000002',
              shipping_address: '200 Second St',
            }),
        ]);

        const deadline = Date.now() + 3000;
        let blockedCount = 0;
        while (Date.now() < deadline) {
          const rows = await ctx.db.execute(sql`
            SELECT count(*)::int AS blocked
            FROM pg_stat_activity
            WHERE pid <> pg_backend_pid()
              AND datname = current_database()
              AND usename = current_user
              AND state = 'active'
              AND wait_event_type = 'Lock'
              AND cardinality(pg_blocking_pids(pid)) > 0
          `);
          blockedCount = Number(
            (rows[0] as { blocked?: number } | undefined)?.blocked ?? 0
          );
          if (blockedCount >= 2) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(blockedCount).toBe(2);

        releaseHolder();
        await holderPromise;
        [res1, res2] = await racePromise;
      } finally {
        releaseHolder();
        await holderPromise.catch(() => {});
        await racePromise?.catch(() => {});
      }

      const statuses = [res1.status, res2.status].sort();
      expect(statuses).toEqual([201, 400]);
      const loser = res1.status === 400 ? res1 : res2;
      expect(loser.body.error.code).toBe('out_of_stock');

      const [scarceFinal] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, scarceProd.id));
      const [plentyFinal] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, plentyProd.id));
      expect(scarceFinal.stockQuantity).toBe(0);
      expect(plentyFinal.stockQuantity).toBe(res1.status === 201 ? 3 : 4);
      expect(await ctx.db.select().from(ctx.schema.shopOrders)).toHaveLength(1);
    });

    it('rolls back decremented stock, order, and items when invoice insert fails mid-transaction', async () => {
      const buyer = await seedAuthUser({ email: 'shop-rollback@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      const prodA = await seedProduct(museum.id, { price: '100000.00', stockQuantity: 5 });
      const prodB = await seedProduct(museum.id, { price: '50000.00', stockQuantity: 4 });

      const cart1Res = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ museum_id: museum.id });
      expect(cart1Res.status).toBe(201);
      const cart1Id = cart1Res.body.data.id;

      const add1 = await request(ctx.app)
        .post(`/api/v1/carts/${cart1Id}/items`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ product_id: prodA.id, quantity: 1 });
      expect(add1.status).toBe(201);

      const firstCheckout = await request(ctx.app)
        .post(`/api/v1/carts/${cart1Id}/checkout`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          shipping_name: 'Buyer One',
          shipping_phone: '0900000001',
          shipping_address: '100 Main St',
        });
      expect(firstCheckout.status).toBe(201);
      expect(firstCheckout.body.data.invoice.invoice_number).toBe('SHP-1');

      const cart2Res = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ museum_id: museum.id });
      expect(cart2Res.status).toBe(201);
      const cart2Id = cart2Res.body.data.id;

      const add2A = await request(ctx.app)
        .post(`/api/v1/carts/${cart2Id}/items`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ product_id: prodA.id, quantity: 2 });
      expect(add2A.status).toBe(201);
      const add2B = await request(ctx.app)
        .post(`/api/v1/carts/${cart2Id}/items`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ product_id: prodB.id, quantity: 3 });
      expect(add2B.status).toBe(201);

      // Rewind invoice_seq so checkout decrements stock & inserts order, then fails on SHP-1 unique constraint
      await ctx.db.execute(sql`ALTER SEQUENCE public.invoice_seq RESTART WITH 1`);

      const failedCheckout = await request(ctx.app)
        .post(`/api/v1/carts/${cart2Id}/checkout`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({
          shipping_name: 'Buyer One',
          shipping_phone: '0900000001',
          shipping_address: '100 Main St',
        });
      expect(failedCheckout.status).toBe(409);
      expect(failedCheckout.body.error.code).toBe('conflict');

      const [prodAAfter] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodA.id));
      const [prodBAfter] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodB.id));
      const [cart2After] = await ctx.db
        .select()
        .from(ctx.schema.carts)
        .where(eq(ctx.schema.carts.id, cart2Id));
      expect(prodAAfter.stockQuantity).toBe(4);
      expect(prodBAfter.stockQuantity).toBe(4);
      expect(cart2After.status).toBe('active');
      expect(await ctx.db.select().from(ctx.schema.shopOrders)).toHaveLength(1);
      expect(await ctx.db.select().from(ctx.schema.shopOrderItems)).toHaveLength(1);
      expect(await ctx.db.select().from(ctx.schema.shopInvoices)).toHaveLength(1);
    });

    it('sweeps expired pending VNPay holds before admin status filtering and handles VNPay cancel rules', async () => {
      const admin = await seedAuthUser({ email: 'vnpay-admin@test.local' });
      const buyer = await seedAuthUser({ email: 'vnpay-buyer@test.local' });
      await seedPublicUser(buyer.id);

      const museum = await seedMuseum({ status: 'published' });
      await assignMuseumAdmin(museum.id, admin.id, 'active');
      const prodA = await seedProduct(museum.id, { price: '100000.00', stockQuantity: 5 });
      const prodB = await seedProduct(museum.id, { price: '50000.00', stockQuantity: 5 });

      const seedVnpayOrder = async (opts: {
        status: 'pending' | 'confirmed';
        paymentStatus: 'unpaid' | 'paid';
        expiresAt: Date;
        items: Array<{ productId: string; productName: string; unitPrice: string; quantity: number }>;
      }) => {
        const [cart] = await ctx.db
          .insert(ctx.schema.carts)
          .values({ userId: buyer.id, museumId: museum.id, status: 'converted' })
          .returning();
        const subtotal = opts.items
          .reduce((sum, item) => sum + Number(item.unitPrice) * item.quantity, 0)
          .toFixed(2);
        const [order] = await ctx.db
          .insert(ctx.schema.shopOrders)
          .values({
            userId: buyer.id,
            museumId: museum.id,
            status: opts.status,
            paymentStatus: opts.paymentStatus,
            vnpayCartId: cart.id,
            vnpayExpiresAt: opts.expiresAt,
            vnpayBillingEmail: 'vnpay-buyer@test.local',
            subtotal,
            shippingFee: '30000.00',
            currency: 'VND',
            shippingName: 'VNPay Buyer',
            shippingPhone: '0900000001',
            shippingAddress: '100 Main St',
          })
          .returning();
        await ctx.db.insert(ctx.schema.shopOrderItems).values(
          opts.items.map((item) => ({
            orderId: order.id,
            productId: item.productId,
            productName: item.productName,
            unitPrice: item.unitPrice,
            quantity: item.quantity,
          }))
        );
        return order;
      };

      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 15 * 60_000);

      // Simulate stock already reserved by 1 expired VNPay order (holds prodA x2, prodB x1)
      // and 1 active pending VNPay order (holds prodA x1)
      await ctx.db
        .update(ctx.schema.souvenirProducts)
        .set({ stockQuantity: 2 })
        .where(eq(ctx.schema.souvenirProducts.id, prodA.id));
      await ctx.db
        .update(ctx.schema.souvenirProducts)
        .set({ stockQuantity: 4 })
        .where(eq(ctx.schema.souvenirProducts.id, prodB.id));

      const expiredOrder = await seedVnpayOrder({
        status: 'pending',
        paymentStatus: 'unpaid',
        expiresAt: past,
        items: [
          { productId: prodA.id, productName: prodA.name, unitPrice: '100000.00', quantity: 2 },
          { productId: prodB.id, productName: prodB.name, unitPrice: '50000.00', quantity: 1 },
        ],
      });
      const pendingOrder = await seedVnpayOrder({
        status: 'pending',
        paymentStatus: 'unpaid',
        expiresAt: future,
        items: [{ productId: prodA.id, productName: prodA.name, unitPrice: '100000.00', quantity: 1 }],
      });
      const paidOrder = await seedVnpayOrder({
        status: 'confirmed',
        paymentStatus: 'paid',
        expiresAt: future,
        items: [{ productId: prodB.id, productName: prodB.name, unitPrice: '50000.00', quantity: 1 }],
      });

      // ?status=pending sweeps expiredOrder BEFORE count/select, leaving only pendingOrder
      const pendingRes = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museum.id}/shop-orders?status=pending`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(pendingRes.status).toBe(200);
      expect(pendingRes.body.pagination.total).toBe(1);
      expect(pendingRes.body.data.map((o: any) => o.id)).toEqual([pendingOrder.id]);

      // ?status=cancelled returns the newly swept expiredOrder
      const cancelledRes = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museum.id}/shop-orders?status=cancelled`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(cancelledRes.status).toBe(200);
      expect(cancelledRes.body.pagination.total).toBe(1);
      expect(cancelledRes.body.data[0]).toMatchObject({
        id: expiredOrder.id,
        status: 'cancelled',
        payment_status: 'failed',
      });

      const [prodAAfterSweep] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodA.id));
      const [prodBAfterSweep] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodB.id));
      expect(prodAAfterSweep.stockQuantity).toBe(4);
      expect(prodBAfterSweep.stockQuantity).toBe(5);

      // Active pending/unpaid VNPay order can be cancelled and restores stock immediately
      const cancelPending = await request(ctx.app)
        .post(`/api/v1/shop-orders/${pendingOrder.id}/cancel`)
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(cancelPending.status).toBe(200);
      expect(cancelPending.body.data).toMatchObject({
        status: 'cancelled',
        payment_status: 'failed',
      });

      const [prodAAfterCancel] = await ctx.db
        .select()
        .from(ctx.schema.souvenirProducts)
        .where(eq(ctx.schema.souvenirProducts.id, prodA.id));
      expect(prodAAfterCancel.stockQuantity).toBe(5);

      // Confirmed/paid VNPay order remains non-cancellable
      const cancelPaid = await request(ctx.app)
        .post(`/api/v1/shop-orders/${paidOrder.id}/cancel`)
        .set('Authorization', `Bearer ${buyer.token}`);
      expect(cancelPaid.status).toBe(400);
      expect(cancelPaid.body.error.code).toBe('order_not_cancellable');
    });
  });

  describe('Group 4: Partial unique indexes & media snake_case projection', () => {
    it('enforces single active cart per user+museum while allowing new cart after abandon', async () => {
      const buyer = await seedAuthUser({ email: 'cart-uniq@test.local' });
      const museum = await seedMuseum({ status: 'published' });

      const first = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ museum_id: museum.id });
      expect(first.status).toBe(201);

      const dup = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ museum_id: museum.id });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('active_cart_exists');

      // Direct DB insert also hits partial unique index carts_active_user_museum_uidx (23505)
      let dbErrCode: string | undefined;
      try {
        await ctx.db.insert(ctx.schema.carts).values({
          userId: buyer.id,
          museumId: museum.id,
          status: 'active',
        });
      } catch (err: unknown) {
        const pgErr = err as { code?: string; cause?: { code?: string } };
        dbErrCode = pgErr.code ?? pgErr.cause?.code;
      }
      expect(dbErrCode).toBe('23505');

      const abandon = await request(ctx.app)
        .patch(`/api/v1/carts/${first.body.data.id}`)
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ status: 'abandoned' });
      expect(abandon.status).toBe(200);

      const afterAbandon = await request(ctx.app)
        .post('/api/v1/carts')
        .set('Authorization', `Bearer ${buyer.token}`)
        .send({ museum_id: museum.id });
      expect(afterAbandon.status).toBe(201);
    });

    it('enforces single primary media per entity and returns snake_case fields from Postgres', async () => {
      const admin = await seedAuthUser({ email: 'media-admin@test.local' });
      const museum = await seedMuseum({ status: 'published' });
      await assignMuseumAdmin(museum.id, admin.id, 'active');
      const artifact = await seedArtifact(museum.id, { status: 'published' });
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

      const upload1 = await request(ctx.app)
        .post('/api/v1/admin/media')
        .set('Authorization', `Bearer ${admin.token}`)
        .field('museum_id', museum.id)
        .field('entity_type', 'artifact')
        .field('entity_id', artifact.id)
        .field('media_type', 'image')
        .field('is_primary', 'true')
        .attach('file', pngBytes, { filename: 'first.png', contentType: 'image/png' });
      expect(upload1.status).toBe(201);
      expect(upload1.body.data).toMatchObject({
        museum_id: museum.id,
        entity_type: 'artifact',
        entity_id: artifact.id,
        is_primary: true,
      });
      expect(upload1.body.data.storage_path).toEqual(expect.any(String));
      expect(upload1.body.data.storagePath).toBeUndefined();

      const upload2 = await request(ctx.app)
        .post('/api/v1/admin/media')
        .set('Authorization', `Bearer ${admin.token}`)
        .field('museum_id', museum.id)
        .field('entity_type', 'artifact')
        .field('entity_id', artifact.id)
        .field('media_type', 'image')
        .field('is_primary', 'true')
        .attach('file', pngBytes, { filename: 'second.png', contentType: 'image/png' });
      expect(upload2.status).toBe(201);
      expect(upload2.body.data.is_primary).toBe(true);

      const upload3 = await request(ctx.app)
        .post('/api/v1/admin/media')
        .set('Authorization', `Bearer ${admin.token}`)
        .field('museum_id', museum.id)
        .field('entity_type', 'artifact')
        .field('entity_id', artifact.id)
        .field('media_type', 'image')
        .field('is_primary', 'false')
        .attach('file', pngBytes, { filename: 'third.png', contentType: 'image/png' });
      expect(upload3.status).toBe(201);
      expect(upload3.body.data.is_primary).toBe(false);

      const promote3 = await request(ctx.app)
        .patch(`/api/v1/admin/media/${upload3.body.data.id}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ is_primary: true });
      expect(promote3.status).toBe(200);
      expect(promote3.body.data.is_primary).toBe(true);
      expect(promote3.body.data.storage_path).toEqual(expect.any(String));
      expect(promote3.body.data.storagePath).toBeUndefined();

      const dbAssets = await ctx.db
        .select()
        .from(ctx.schema.mediaAssets)
        .where(eq(ctx.schema.mediaAssets.entityId, artifact.id));
      const primaries = dbAssets.filter((a) => a.isPrimary);
      expect(primaries).toHaveLength(1);
      expect(primaries[0].id).toBe(upload3.body.data.id);

      // Direct DB insert of a second is_primary=true violates media_assets_primary_entity_uidx (23505)
      let dupPrimaryCode: string | undefined;
      try {
        await seedMediaAsset(museum.id, 'artifact', artifact.id, { isPrimary: true });
      } catch (err: unknown) {
        const pgErr = err as { code?: string; cause?: { code?: string } };
        dupPrimaryCode = pgErr.code ?? pgErr.cause?.code;
      }
      expect(dupPrimaryCode).toBe('23505');
    });
  });

  describe('Group 5: Admin museum stats aggregation on real Postgres', () => {
    it('aggregates paid ticket/shop revenue in VN timezone windows and isolates museums', async () => {
      const admin = await seedAuthUser({ email: 'stats-admin@test.local' });
      const buyer = await seedAuthUser({ email: 'stats-buyer@test.local' });
      await seedPublicUser(buyer.id);

      const museumA = await seedMuseum({ status: 'published' });
      const museumB = await seedMuseum({ status: 'published' });
      await assignMuseumAdmin(museumA.id, admin.id, 'active');
      const ticketA = await seedTicketType(museumA.id, { price: '100000.00' });
      const ticketB = await seedTicketType(museumB.id, { price: '999000.00' });

      // 2026-12-01 23:59:59.999+07:00 -> 2026-12-01; 2026-12-02 00:00:00+07:00 -> 2026-12-02
      const insertedTickets = await ctx.db
        .insert(ctx.schema.ticketOrders)
        .values([
          {
            userId: buyer.id,
            museumId: museumA.id,
            visitDate: '2026-12-05',
            timeSlot: '09:00-11:00',
            status: 'confirmed',
            paymentStatus: 'paid',
            totalAmount: '200000.00',
            currency: 'VND',
            createdAt: new Date('2026-12-01T16:59:59.999Z'),
          },
          {
            userId: buyer.id,
            museumId: museumA.id,
            visitDate: '2026-12-05',
            timeSlot: '11:00-13:00',
            status: 'confirmed',
            paymentStatus: 'paid',
            totalAmount: '300000.00',
            currency: 'VND',
            createdAt: new Date('2026-12-01T17:00:00.000Z'),
          },
          {
            userId: buyer.id,
            museumId: museumA.id,
            visitDate: '2026-12-05',
            timeSlot: '16:00-18:00',
            status: 'cancelled',
            paymentStatus: 'paid',
            totalAmount: '400000.00',
            currency: 'VND',
            createdAt: new Date('2026-12-02T04:00:00.000Z'),
          },
          {
            userId: buyer.id,
            museumId: museumA.id,
            visitDate: '2026-12-05',
            timeSlot: '14:00-16:00',
            status: 'pending',
            paymentStatus: 'unpaid',
            totalAmount: '500000.00',
            currency: 'VND',
            createdAt: new Date('2026-12-02T05:00:00.000Z'),
          },
          {
            userId: buyer.id,
            museumId: museumB.id,
            visitDate: '2026-12-05',
            timeSlot: '09:00-11:00',
            status: 'confirmed',
            paymentStatus: 'paid',
            totalAmount: '999000.00',
            currency: 'VND',
            createdAt: new Date('2026-12-02T05:00:00.000Z'),
          },
        ])
        .returning({
          id: ctx.schema.ticketOrders.id,
          totalAmount: ctx.schema.ticketOrders.totalAmount,
        });

      const orderIdFor = (amount: string) =>
        insertedTickets.find((row) => row.totalAmount === amount)!.id;

      await ctx.db.insert(ctx.schema.ticketOrderItems).values([
        { ticketOrderId: orderIdFor('200000.00'), ticketTypeId: ticketA.id, quantity: 2, unitPrice: '100000.00' },
        { ticketOrderId: orderIdFor('300000.00'), ticketTypeId: ticketA.id, quantity: 3, unitPrice: '100000.00' },
        { ticketOrderId: orderIdFor('400000.00'), ticketTypeId: ticketA.id, quantity: 4, unitPrice: '100000.00' },
        { ticketOrderId: orderIdFor('500000.00'), ticketTypeId: ticketA.id, quantity: 5, unitPrice: '100000.00' },
        { ticketOrderId: orderIdFor('999000.00'), ticketTypeId: ticketB.id, quantity: 1, unitPrice: '999000.00' },
      ]);

      await ctx.db.insert(ctx.schema.shopOrders).values([
        {
          userId: buyer.id,
          museumId: museumA.id,
          status: 'confirmed',
          paymentStatus: 'paid',
          subtotal: '120000.00',
          shippingFee: '30000.00',
          currency: 'VND',
          shippingName: 'A',
          shippingPhone: '0900000001',
          shippingAddress: 'Addr 1',
          createdAt: new Date('2026-12-02T16:59:59.999Z'),
        },
        {
          userId: buyer.id,
          museumId: museumA.id,
          status: 'shipped',
          paymentStatus: 'paid',
          subtotal: '70000.00',
          shippingFee: '30000.00',
          currency: 'VND',
          shippingName: 'B',
          shippingPhone: '0900000002',
          shippingAddress: 'Addr 2',
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
        },
        {
          userId: buyer.id,
          museumId: museumA.id,
          status: 'cancelled',
          paymentStatus: 'paid',
          subtotal: '150000.00',
          shippingFee: '30000.00',
          currency: 'VND',
          shippingName: 'Cancelled Order',
          shippingPhone: '0900000005',
          shippingAddress: 'Addr 5',
          createdAt: new Date('2026-12-01T12:00:00.000Z'),
        },
        {
          userId: buyer.id,
          museumId: museumA.id,
          status: 'confirmed',
          paymentStatus: 'paid',
          subtotal: '200000.00',
          shippingFee: '30000.00',
          currency: 'VND',
          shippingName: 'Outside Window',
          shippingPhone: '0900000003',
          shippingAddress: 'Addr 3',
          createdAt: new Date('2026-12-02T17:00:00.000Z'),
        },
        {
          userId: buyer.id,
          museumId: museumB.id,
          status: 'confirmed',
          paymentStatus: 'paid',
          subtotal: '300000.00',
          shippingFee: '30000.00',
          currency: 'VND',
          shippingName: 'Other Museum',
          shippingPhone: '0900000004',
          shippingAddress: 'Addr 4',
          createdAt: new Date('2026-12-02T05:00:00.000Z'),
        },
      ]);

      const statsRes = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museumA.id}/stats?from=2026-12-01&to=2026-12-02`)
        .set('Authorization', `Bearer ${admin.token}`);

      expect(statsRes.status).toBe(200);
      expect(statsRes.body.data).toMatchObject({
        museum_id: museumA.id,
        from: '2026-12-01',
        to: '2026-12-02',
        timezone: 'Asia/Ho_Chi_Minh',
        currency: 'VND',
        summary: {
          tickets_sold: 5,
          ticket_orders_paid: 2,
          ticket_revenue: '500000.00',
          shop_orders_paid: 2,
          shop_revenue: '250000.00',
          pending_shop_orders: 2,
        },
        daily: [
          {
            date: '2026-12-01',
            tickets_sold: 2,
            ticket_orders: 1,
            ticket_revenue: '200000.00',
            shop_orders: 1,
            shop_revenue: '100000.00',
          },
          {
            date: '2026-12-02',
            tickets_sold: 3,
            ticket_orders: 1,
            ticket_revenue: '300000.00',
            shop_orders: 1,
            shop_revenue: '150000.00',
          },
        ],
      });
    });
  });

  describe('Group 6: Public visibility vs admin media on real Postgres', () => {
    it('hides published items in draft museums from public routes while admin media sees all museum media', async () => {
      const draftMuseum = await seedMuseum({ status: 'draft' });
      const publishedMuseum = await seedMuseum({ status: 'published' });

      const pubArtifactInDraftMuseum = await seedArtifact(draftMuseum.id, {
        status: 'published',
      });
      const draftArtifactInDraftMuseum = await seedArtifact(draftMuseum.id, {
        status: 'draft',
      });
      const pubProductInDraftMuseum = await seedProduct(draftMuseum.id, {
        status: 'published',
      });
      await seedTicketType(draftMuseum.id, { isAvailable: true });

      const pubProductInPubMuseum = await seedProduct(publishedMuseum.id, {
        status: 'published',
      });
      const draftArtifactInPubMuseum = await seedArtifact(publishedMuseum.id, {
        status: 'draft',
      });

      const mediaPubArtifact = await seedMediaAsset(
        draftMuseum.id,
        'artifact',
        pubArtifactInDraftMuseum.id,
        { isPrimary: true }
      );
      const mediaDraftArtifact = await seedMediaAsset(
        draftMuseum.id,
        'artifact',
        draftArtifactInDraftMuseum.id
      );
      const mediaPubProduct = await seedMediaAsset(
        draftMuseum.id,
        'souvenir',
        pubProductInDraftMuseum.id,
        { isPrimary: true }
      );
      const mediaDraftInPubMuseum = await seedMediaAsset(
        publishedMuseum.id,
        'artifact',
        draftArtifactInPubMuseum.id
      );

      const draftAdmin = await seedAuthUser();
      await assignMuseumAdmin(draftMuseum.id, draftAdmin.id);

      const otherAdmin = await seedAuthUser();
      await assignMuseumAdmin(publishedMuseum.id, otherAdmin.id);

      const notFoundResponses = await Promise.all([
        request(ctx.app).get(`/api/v1/museums/${draftMuseum.slug}`),
        request(ctx.app).get(`/api/v1/museums/${draftMuseum.id}/artifacts`),
        request(ctx.app).get(`/api/v1/artifacts/${pubArtifactInDraftMuseum.id}`),
        request(ctx.app).get(`/api/v1/artifacts/${draftArtifactInPubMuseum.id}`),
        request(ctx.app).get(`/api/v1/museums/${draftMuseum.id}/products`),
        request(ctx.app).get(`/api/v1/products/${pubProductInDraftMuseum.id}`),
        request(ctx.app).get(`/api/v1/museums/${draftMuseum.id}/ticket-types`),
        request(ctx.app).get(
          `/api/v1/media?entity_type=artifact&entity_id=${pubArtifactInDraftMuseum.id}`
        ),
        request(ctx.app).get(
          `/api/v1/media?entity_type=souvenir&entity_id=${pubProductInDraftMuseum.id}`
        ),
        request(ctx.app).get(
          `/api/v1/media?entity_type=artifact&entity_id=${draftArtifactInPubMuseum.id}`
        ),
      ]);

      for (const res of notFoundResponses) {
        expect(res.status).toBe(404);
      }

      const museumsRes = await request(ctx.app).get('/api/v1/museums');
      expect(museumsRes.status).toBe(200);
      const museumIds = (museumsRes.body.data as Array<{ id: string }>).map((m) => m.id);
      expect(museumIds).toContain(publishedMuseum.id);
      expect(museumIds).not.toContain(draftMuseum.id);

      const filteredProductsRes = await request(ctx.app).get(
        `/api/v1/products?museum_id=${draftMuseum.id}`
      );
      expect(filteredProductsRes.status).toBe(200);
      expect(filteredProductsRes.body.data).toEqual([]);
      expect(filteredProductsRes.body.pagination.total).toBe(0);

      const allProductsRes = await request(ctx.app).get('/api/v1/products');
      expect(allProductsRes.status).toBe(200);
      const productIds = (allProductsRes.body.data as Array<{ id: string }>).map(
        (p) => p.id
      );
      expect(productIds).toContain(pubProductInPubMuseum.id);
      expect(productIds).not.toContain(pubProductInDraftMuseum.id);

      const forbiddenRes = await request(ctx.app)
        .get(`/api/v1/admin/media?museum_id=${draftMuseum.id}`)
        .set('Authorization', `Bearer ${otherAdmin.token}`);
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.body.error.code).toBe('not_museum_admin');

      const adminMediaRes = await request(ctx.app)
        .get(`/api/v1/admin/media?museum_id=${draftMuseum.id}`)
        .set('Authorization', `Bearer ${draftAdmin.token}`);
      expect(adminMediaRes.status).toBe(200);
      expect(adminMediaRes.body.pagination.total).toBe(3);
      const adminMediaIds = (adminMediaRes.body.data as Array<{ id: string }>).map(
        (m) => m.id
      );
      expect(adminMediaIds).toHaveLength(3);
      expect(adminMediaIds).toEqual(
        expect.arrayContaining([
          mediaPubArtifact.id,
          mediaDraftArtifact.id,
          mediaPubProduct.id,
        ])
      );
      expect(adminMediaIds).not.toContain(mediaDraftInPubMuseum.id);
    });
  });
});
