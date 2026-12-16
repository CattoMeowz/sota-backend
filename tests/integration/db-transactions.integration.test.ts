import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTodayVN, shiftVnDate } from '../../src/lib/timezone';
import {
  assignMuseumAdmin,
  grantRole,
  initIntegrationContext,
  resetTestDatabase,
  seedAuthUser,
  seedMuseum,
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
  });
});
