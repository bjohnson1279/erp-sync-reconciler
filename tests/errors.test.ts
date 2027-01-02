import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/api/app.js';
import {
  DomainValidationError,
  type LedgerRecord,
  type ReconciliationConfig,
  reconcileSnapshots,
} from '../src/domain/index.js';

describe('API error responses', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp({ logger: false, enableDocs: false });
    app.get('/domain-error', async () => {
      throw new DomainValidationError('INVALID_CONFIG', 'bad tolerance', 'config.amountTolerance');
    });
    app.get('/crash', async () => {
      throw new Error('password=hunter2');
    });
    app.get('/teapot', async () => {
      throw Object.assign(new Error('short and stout'), { statusCode: 418 });
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/reconcile',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ title: 'Bad Request', status: 400 });
  });

  it('returns 422 with the field and code for a domain error', async () => {
    const res = await app.inject('/domain-error');
    expect(res.statusCode).toBe(422);
    expect(res.json().errors).toEqual([
      { field: 'config.amountTolerance', code: 'INVALID_CONFIG', message: 'bad tolerance' },
    ]);
  });

  it('returns 500 without leaking the error message', async () => {
    const res = await app.inject('/crash');
    expect(res.statusCode).toBe(500);
    expect(res.json().title).toBe('Internal Server Error');
    expect(res.body).not.toContain('hunter2');
  });

  it('keeps the status code an error carries', async () => {
    expect((await app.inject('/teapot')).statusCode).toBe(418);
  });
});

describe('engine input checks', () => {
  const config: ReconciliationConfig = {
    amountTolerance: '0.01',
    timingLagGraceSeconds: 60,
    defaultCurrency: 'USD',
  };
  const record: LedgerRecord = {
    recordId: 'r1',
    idempotencyKey: 'k1',
    recordType: 'ORDER',
    amount: '10.00',
    currency: 'USD',
    occurredAt: '2026-01-01T00:00:00Z',
    status: 'POSTED',
  };
  const run = (c: Partial<ReconciliationConfig>, r: Partial<LedgerRecord> = {}, asOf = '2026-01-02T00:00:00Z') =>
    reconcileSnapshots({
      config: { ...config, ...c },
      asOfTimestamp: asOf,
      localRecords: [{ ...record, ...r }],
      erpRecords: [],
    });
  const failure = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      if (error instanceof DomainValidationError) return [error.code, error.field];
      throw error;
    }
    return 'no error';
  };

  it.each<[string, Partial<ReconciliationConfig>, string]>([
    ['negative tolerance', { amountTolerance: '-1' }, 'config.amountTolerance'],
    ['fractional grace period', { timingLagGraceSeconds: 1.5 }, 'config.timingLagGraceSeconds'],
    ['negative grace period', { timingLagGraceSeconds: -1 }, 'config.timingLagGraceSeconds'],
    ['bad currency', { defaultCurrency: 'US' }, 'config.defaultCurrency'],
    ['negative basis points', { fxToleranceBps: -1 }, 'config.fxToleranceBps'],
    ['infinite basis points', { fxToleranceBps: Number.POSITIVE_INFINITY }, 'config.fxToleranceBps'],
  ])('rejects a %s', (_name, override, field) => {
    expect(failure(() => run(override))).toEqual(['INVALID_CONFIG', field]);
  });

  it.each([
    ['', 'INVALID_DECIMAL'],
    ['ten', 'INVALID_DECIMAL'],
    ['Infinity', 'NON_FINITE_DECIMAL'],
  ])('rejects the amount "%s"', (amount, code) => {
    expect(failure(() => run({}, { amount }))).toEqual([code, 'localRecords[0].amount']);
  });

  it('rejects empty and unreadable timestamps', () => {
    expect(failure(() => run({}, {}, ''))).toEqual(['INVALID_TIMESTAMP', 'asOfTimestamp']);
    expect(failure(() => run({}, { occurredAt: 'soon' }))).toEqual([
      'INVALID_TIMESTAMP',
      'localRecords[0].occurredAt',
    ]);
  });

  it('emits no actions when they are switched off', () => {
    const result = run({ autoEmitCompensatingEntries: false });
    expect(result.summary.counts.MISSING_IN_ERP).toBe(1);
    expect(result.actions).toEqual([]);
  });

  it('gives the same id whatever order near-identical records arrive in', () => {
    const records: LedgerRecord[] = [
      record,
      { ...record, direction: 'DEBIT' },
      { ...record, externalRef: 'x' },
      { ...record, metadata: { a: '1' } },
      { ...record, metadata: { a: '2' } },
    ];
    const id = (erpRecords: LedgerRecord[]) =>
      reconcileSnapshots({
        config,
        asOfTimestamp: '2026-01-02T00:00:00Z',
        localRecords: [],
        erpRecords,
      }).reconciliationId;
    expect(id([...records].reverse())).toBe(id(records));
  });
});
