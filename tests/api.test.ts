import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.js';
import { ReconciliationResultSchema } from '../src/schemas/index.js';

describe('HTTP API (Fastify inject tests)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp({ logger: false, enableDocs: true });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('11a. GET /health returns 200 ok service payload', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      service: 'erp-sync-reconciler',
      version: '1.0.0',
    });
  });

  it('11b. POST /v1/reconcile returns 200 with schema-valid deterministic ReconciliationResult', async () => {
    const payload = {
      config: {
        amountTolerance: '0.01',
        fxToleranceBps: 25,
        timingLagGraceSeconds: 900,
        defaultCurrency: 'USD',
        autoEmitCompensatingEntries: true,
      },
      asOfTimestamp: '2026-06-15T12:00:00.000Z',
      localRecords: [
        {
          recordId: 'loc-100',
          idempotencyKey: 'order-100',
          recordType: 'ORDER',
          amount: '100.00',
          currency: 'USD',
          occurredAt: '2026-06-15T11:00:00.000Z',
          status: 'POSTED',
        },
        {
          recordId: 'loc-101',
          idempotencyKey: 'order-101',
          recordType: 'ORDER',
          amount: '50.00',
          currency: 'USD',
          occurredAt: '2026-06-15T11:55:00.000Z',
          status: 'POSTED',
        },
      ],
      erpRecords: [
        {
          recordId: 'erp-100',
          idempotencyKey: 'order-100',
          recordType: 'ORDER',
          amount: '100.01',
          currency: 'USD',
          occurredAt: '2026-06-15T11:01:00.000Z',
          status: 'POSTED',
          externalRef: 'NS-100',
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: '/v1/reconcile',
      payload,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    const parsed = ReconciliationResultSchema.safeParse(body);
    expect(parsed.success).toBe(true);

    expect(body.summary.counts.MATCHED_WITH_ROUNDING).toBe(1);
    expect(body.summary.counts.TIMING_LAG).toBe(1);
    expect(body.actions).toHaveLength(2);
    expect(body.actions.map((a: { type: string }) => a.type)).toEqual([
      'POST_ROUNDING_ADJUSTMENT',
      'DEFER_FOR_RETRY',
    ]);
  });

  it('11c. POST /v1/reconcile returns 400 RFC 7807 application/problem+json on schema validation errors', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/reconcile',
      payload: {
        config: {
          amountTolerance: 'not-a-decimal',
          timingLagGraceSeconds: -10,
          defaultCurrency: 'US',
        },
        asOfTimestamp: 'invalid-date',
        localRecords: [],
        erpRecords: [],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');

    const body = res.json();
    expect(body).toMatchObject({
      type: 'https://erp-sync-reconciler.dev/problems/validation-error',
      title: 'Validation Error',
      status: 400,
      instance: '/v1/reconcile',
    });
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors.length).toBeGreaterThan(0);
  });

  it('11d. GET /docs/json serves OpenAPI 3.1 specification when enableDocs is true', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/docs/json',
    });

    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info.title).toBe('ERP Sync Reconciler API');
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/v1/reconcile']).toBeDefined();
  });

  it('11e. disables /docs/json cleanly when enableDocs is false (Lambda mode)', async () => {
    const docsDisabledApp = buildApp({ logger: false, enableDocs: false });
    await docsDisabledApp.ready();

    try {
      const docsRes = await docsDisabledApp.inject({
        method: 'GET',
        url: '/docs/json',
      });
      expect(docsRes.statusCode).toBe(404);

      const healthRes = await docsDisabledApp.inject({
        method: 'GET',
        url: '/health',
      });
      expect(healthRes.statusCode).toBe(200);
    } finally {
      await docsDisabledApp.close();
    }
  });
});
