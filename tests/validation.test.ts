import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.js';
import { IsoTimestampSchema } from '../src/schemas/index.js';

const TIMESTAMP_MESSAGE = 'Must be a valid ISO-8601 timestamp with UTC or offset';

describe('IsoTimestampSchema', () => {
  it.each([
    '2026-01-02T00:00:00Z',
    '2026-01-02T00:00:00.123456Z',
    '2026-01-02T00:00:00+05:30',
    '2026-01-02T00:00Z',
    '2026-01-02T00:00+05:30',
  ])('accepts %s', (value) => {
    expect(IsoTimestampSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    '2026-01-02T00:00:00',
    '2026-01-02T00:00',
    '2026-01-02',
    '2026-02-30T00:00:00Z',
    '2026-02-30T00:00Z',
    '2026-01-02T25:00Z',
    '',
  ])('rejects "%s"', (value) => {
    const result = IsoTimestampSchema.safeParse(value);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([TIMESTAMP_MESSAGE]);
  });
});

describe('request validation', () => {
  let app: FastifyInstance;

  const post = (overrides: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/reconcile',
      payload: {
        config: { amountTolerance: '0.01', timingLagGraceSeconds: 60, defaultCurrency: 'USD' },
        asOfTimestamp: '2026-01-02T00:00:00Z',
        localRecords: [],
        erpRecords: [],
        ...overrides,
      },
    });

  beforeAll(async () => {
    app = buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('accepts a timestamp without seconds', async () => {
    const res = await post({ asOfTimestamp: '2026-01-02T00:00Z' });
    expect(res.statusCode).toBe(200);
  });

  it('names the field that failed, including inside a list', async () => {
    const res = await post({
      asOfTimestamp: 'yesterday',
      localRecords: [
        {
          recordId: 'r1',
          idempotencyKey: 'k1',
          recordType: 'ORDER',
          amount: '1e5',
          currency: 'USD',
          occurredAt: '2026-01-01T00:00:00Z',
          status: 'POSTED',
        },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors).toEqual([
      {
        field: 'localRecords.0.amount',
        code: 'invalid_format',
        message: 'Must be a valid base-10 decimal string',
      },
      { field: 'asOfTimestamp', code: 'invalid_format', message: TIMESTAMP_MESSAGE },
    ]);
  });

  it('rejects unknown fields', async () => {
    const res = await post({ extra: 1 });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors[0].code).toBe('unrecognized_keys');
  });

  it('documents timestamps as date-time', async () => {
    const spec = (await app.inject('/docs/json')).json();
    const body = spec.paths['/v1/reconcile'].post.requestBody.content['application/json'].schema;
    expect(body.properties.asOfTimestamp).toMatchObject({ type: 'string', format: 'date-time' });
  });
});
