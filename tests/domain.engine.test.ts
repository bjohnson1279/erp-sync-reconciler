import { describe, expect, it } from 'vitest';
import {
  DomainValidationError,
  reconcileSnapshots,
  type LedgerRecord,
  type ReconciliationConfig,
} from '../src/domain/index.js';

const BASE_CONFIG: ReconciliationConfig = {
  amountTolerance: '0.01',
  fxToleranceBps: 25,
  timingLagGraceSeconds: 900,
  defaultCurrency: 'USD',
  autoEmitCompensatingEntries: true,
};

const AS_OF = '2026-06-15T12:00:00.000Z';

function makeRecord(overrides: Partial<LedgerRecord> & { recordId: string; idempotencyKey: string }): LedgerRecord {
  return {
    recordType: 'ORDER',
    amount: '100.00',
    currency: 'USD',
    occurredAt: '2026-06-15T11:00:00.000Z',
    status: 'POSTED',
    ...overrides,
  };
}

describe('reconcileSnapshots — core domain engine', () => {
  it('1. exact match & ordering independence: shuffled inputs produce identical reconciliationId, summary, items, and actions', () => {
    const localA = makeRecord({
      recordId: 'loc-1',
      idempotencyKey: 'ord-001',
      amount: '150.00',
      metadata: { subsidiary: 'US-EAST', market: 'retail' },
    });
    const localB = makeRecord({
      recordId: 'loc-2',
      idempotencyKey: 'ord-002',
      amount: '249.99',
      metadata: { market: 'wholesale', subsidiary: 'US-WEST' },
    });
    const localC = makeRecord({
      recordId: 'loc-3',
      idempotencyKey: 'ord-003',
      amount: '75.50',
      recordType: 'PAYMENT',
    });

    const erpA = makeRecord({
      recordId: 'erp-1',
      idempotencyKey: 'ord-001',
      amount: '150.00',
      externalRef: 'NS-1001',
      metadata: { market: 'retail', subsidiary: 'US-EAST' },
    });
    const erpB = makeRecord({
      recordId: 'erp-2',
      idempotencyKey: 'ord-002',
      amount: '249.99',
      externalRef: 'NS-1002',
      metadata: { subsidiary: 'US-WEST', market: 'wholesale' },
    });
    const erpC = makeRecord({
      recordId: 'erp-3',
      idempotencyKey: 'ord-003',
      amount: '75.50',
      recordType: 'PAYMENT',
      externalRef: 'NS-1003',
    });

    const res1 = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [localA, localB, localC],
      erpRecords: [erpA, erpB, erpC],
      asOfTimestamp: AS_OF,
    });

    const res2 = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [localC, localA, localB],
      erpRecords: [erpB, erpC, erpA],
      asOfTimestamp: AS_OF,
    });

    expect(res1.reconciliationId).toMatch(/^[a-f0-9]{64}$/);
    expect(res1.reconciliationId).toBe(res2.reconciliationId);
    expect(res1.summary).toEqual(res2.summary);
    expect(res1.items).toEqual(res2.items);
    expect(res1.actions).toEqual(res2.actions);
    expect(res1.auditTrail).toEqual(res2.auditTrail);

    expect(res1.summary.counts.MATCHED).toBe(3);
    expect(res1.summary.totalLocalAmount).toBe('475.49');
    expect(res1.summary.totalErpAmount).toBe('475.49');
    expect(res1.summary.netVarianceAmount).toBe('0.00');
    expect(res1.actions).toHaveLength(0);
    expect(res1.items.map((i) => i.idempotencyKey)).toEqual(['ord-001', 'ord-002', 'ord-003']);
  });

  it('2. penny rounding tolerance (MATCHED_WITH_ROUNDING): $100.00 vs $100.01 within 0.01 tolerance', () => {
    const local = makeRecord({ recordId: 'loc-1', idempotencyKey: 'ord-penny', amount: '100.00' });
    const erp = makeRecord({ recordId: 'erp-1', idempotencyKey: 'ord-penny', amount: '100.01' });

    const result = reconcileSnapshots({
      config: { ...BASE_CONFIG, amountTolerance: '0.01', fxToleranceBps: undefined },
      localRecords: [local],
      erpRecords: [erp],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.MATCHED_WITH_ROUNDING).toBe(1);
    expect(result.items[0]?.classification).toBe('MATCHED_WITH_ROUNDING');
    expect(result.items[0]?.varianceAmount).toBe('-0.01');
    expect(result.items[0]?.varianceBps).toBe('1.00');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({
      type: 'POST_ROUNDING_ADJUSTMENT',
      idempotencyKey: 'ord-penny',
      suggestedDeltaAmount: '-0.01',
      currency: 'USD',
      reasonCode: 'ROUNDING_WITHIN_AMOUNT_TOLERANCE',
    });

    // Respects autoEmitCompensatingEntries: false
    const suppressed = reconcileSnapshots({
      config: {
        ...BASE_CONFIG,
        amountTolerance: '0.01',
        fxToleranceBps: undefined,
        autoEmitCompensatingEntries: false,
      },
      localRecords: [local],
      erpRecords: [erp],
      asOfTimestamp: AS_OF,
    });
    expect(suppressed.items[0]?.classification).toBe('MATCHED_WITH_ROUNDING');
    expect(suppressed.actions).toHaveLength(0);
  });

  it('2b. basis points tolerance (fxToleranceBps) matches proportional variance within bps limit', () => {
    const local = makeRecord({ recordId: 'loc-fx', idempotencyKey: 'ord-fx', amount: '1000.00' });
    const erp = makeRecord({ recordId: 'erp-fx', idempotencyKey: 'ord-fx', amount: '1001.50' });

    const result = reconcileSnapshots({
      config: { ...BASE_CONFIG, amountTolerance: '0.01', fxToleranceBps: 25 },
      localRecords: [local],
      erpRecords: [erp],
      asOfTimestamp: AS_OF,
    });

    expect(result.items[0]?.classification).toBe('MATCHED_WITH_ROUNDING');
    expect(result.items[0]?.varianceAmount).toBe('-1.50');
    expect(result.items[0]?.varianceBps).toBe('15.00');
    expect(result.actions[0]?.type).toBe('POST_ROUNDING_ADJUSTMENT');
    expect(result.actions[0]?.reasonCode).toBe('ROUNDING_WITHIN_FX_TOLERANCE_BPS');
  });

  it('3. amount mismatch exceeding tolerance: $100.00 vs $102.50 flags AMOUNT_MISMATCH with exact -2.50 variance', () => {
    const local = makeRecord({ recordId: 'loc-1', idempotencyKey: 'ord-mismatch', amount: '100.00' });
    const erp = makeRecord({ recordId: 'erp-1', idempotencyKey: 'ord-mismatch', amount: '102.50' });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [local],
      erpRecords: [erp],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.AMOUNT_MISMATCH).toBe(1);
    expect(result.summary.netVarianceAmount).toBe('-2.50');
    expect(result.items[0]?.classification).toBe('AMOUNT_MISMATCH');
    expect(result.items[0]?.varianceAmount).toBe('-2.50');
    expect(result.items[0]?.varianceBps).toBe('250.00');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({
      type: 'FLAG_MANUAL_REVIEW',
      idempotencyKey: 'ord-mismatch',
      suggestedDeltaAmount: '-2.50',
      currency: 'USD',
      reasonCode: 'AMOUNT_VARIANCE_EXCEEDS_TOLERANCE',
    });
  });

  it('4. timing lag grace window: younger than grace -> TIMING_LAG (DEFER_FOR_RETRY); older -> MISSING_IN_ERP (PUSH_TO_ERP)', () => {
    // 5 minutes before AS_OF (300s < 900s grace)
    const youngLocal = makeRecord({
      recordId: 'loc-young',
      idempotencyKey: 'ord-young',
      amount: '45.00',
      occurredAt: '2026-06-15T11:55:00.000Z',
    });
    // Exactly at grace boundary (900s >= 900s)
    const boundaryLocal = makeRecord({
      recordId: 'loc-boundary',
      idempotencyKey: 'ord-boundary',
      amount: '55.00',
      occurredAt: '2026-06-15T11:45:00.000Z',
    });
    // 30 minutes before AS_OF (1800s >= 900s grace)
    const staleLocal = makeRecord({
      recordId: 'loc-stale',
      idempotencyKey: 'ord-stale',
      amount: '80.00',
      occurredAt: '2026-06-15T11:30:00.000Z',
    });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [youngLocal, boundaryLocal, staleLocal],
      erpRecords: [],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.TIMING_LAG).toBe(1);
    expect(result.summary.counts.MISSING_IN_ERP).toBe(2);

    const byKey = new Map(result.items.map((item) => [item.idempotencyKey, item]));
    const actionByKey = new Map(result.actions.map((act) => [act.idempotencyKey, act]));

    expect(byKey.get('ord-young')?.classification).toBe('TIMING_LAG');
    expect(actionByKey.get('ord-young')?.type).toBe('DEFER_FOR_RETRY');

    expect(byKey.get('ord-boundary')?.classification).toBe('MISSING_IN_ERP');
    expect(actionByKey.get('ord-boundary')?.type).toBe('PUSH_TO_ERP');

    expect(byKey.get('ord-stale')?.classification).toBe('MISSING_IN_ERP');
    expect(actionByKey.get('ord-stale')?.type).toBe('PUSH_TO_ERP');
    expect(actionByKey.get('ord-stale')?.suggestedDeltaAmount).toBe('80.00');
  });

  it('5. orphaned ERP record: record present only in ERP beyond grace classifies as MISSING_IN_LOCAL (FLAG_MANUAL_REVIEW)', () => {
    const orphanErp = makeRecord({
      recordId: 'erp-orphan-1',
      idempotencyKey: 'erp-manual-je-99',
      recordType: 'ADJUSTMENT',
      amount: '310.25',
      occurredAt: '2026-06-15T10:00:00.000Z',
      externalRef: 'QB-JE-99',
    });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [],
      erpRecords: [orphanErp],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.MISSING_IN_LOCAL).toBe(1);
    expect(result.summary.netVarianceAmount).toBe('-310.25');
    expect(result.items[0]?.classification).toBe('MISSING_IN_LOCAL');
    expect(result.items[0]?.varianceAmount).toBe('-310.25');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({
      type: 'FLAG_MANUAL_REVIEW',
      idempotencyKey: 'erp-manual-je-99',
      suggestedDeltaAmount: '-310.25',
      currency: 'USD',
      reasonCode: 'ORPHANED_ERP_RECORD',
    });
  });

  it('6. status mismatch (voided locally, posted in ERP): classifies as STATUS_MISMATCH and emits VOID_IN_ERP', () => {
    const localVoided = makeRecord({
      recordId: 'loc-void-1',
      idempotencyKey: 'ord-voided',
      amount: '125.00',
      status: 'VOIDED',
    });
    const erpPosted = makeRecord({
      recordId: 'erp-post-1',
      idempotencyKey: 'ord-voided',
      amount: '125.00',
      status: 'POSTED',
      externalRef: 'NS-555',
    });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [localVoided],
      erpRecords: [erpPosted],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.STATUS_MISMATCH).toBe(1);
    expect(result.items[0]?.classification).toBe('STATUS_MISMATCH');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({
      type: 'VOID_IN_ERP',
      idempotencyKey: 'ord-voided',
      suggestedDeltaAmount: '-125.00',
      currency: 'USD',
      reasonCode: 'LOCAL_VOIDED_ERP_ACTIVE',
    });
  });

  it('7. currency mismatch: same idempotencyKey with USD vs CAD classifies as CURRENCY_MISMATCH', () => {
    const localUsd = makeRecord({
      recordId: 'loc-usd',
      idempotencyKey: 'ord-fx-mismatch',
      amount: '200.00',
      currency: 'USD',
    });
    const erpCad = makeRecord({
      recordId: 'erp-cad',
      idempotencyKey: 'ord-fx-mismatch',
      amount: '200.00',
      currency: 'CAD',
    });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [localUsd],
      erpRecords: [erpCad],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.CURRENCY_MISMATCH).toBe(1);
    expect(result.items[0]?.classification).toBe('CURRENCY_MISMATCH');
    expect(result.items[0]?.varianceAmount).toBeUndefined();
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({
      type: 'FLAG_MANUAL_REVIEW',
      idempotencyKey: 'ord-fx-mismatch',
      currency: 'USD',
      reasonCode: 'CURRENCY_MISMATCH',
    });
  });

  it('8. duplicate in ERP: two ERP rows sharing one idempotencyKey classifies as DUPLICATE_IN_ERP and emits FLAG_MANUAL_REVIEW', () => {
    const local = makeRecord({
      recordId: 'loc-dup',
      idempotencyKey: 'ord-dup-1',
      amount: '50.00',
    });
    const erp1 = makeRecord({
      recordId: 'erp-dup-1',
      idempotencyKey: 'ord-dup-1',
      amount: '50.00',
      externalRef: 'NS-701',
    });
    const erp2 = makeRecord({
      recordId: 'erp-dup-2',
      idempotencyKey: 'ord-dup-1',
      amount: '50.00',
      externalRef: 'NS-702',
    });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [local],
      erpRecords: [erp2, erp1],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.DUPLICATE_IN_ERP).toBe(1);
    expect(result.items[0]?.classification).toBe('DUPLICATE_IN_ERP');
    expect(result.items[0]?.duplicateErpRecords).toHaveLength(2);
    expect(result.items[0]?.duplicateErpRecords?.map((r) => r.recordId)).toEqual([
      'erp-dup-1',
      'erp-dup-2',
    ]);
    expect(result.items[0]?.varianceAmount).toBe('-50.00');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({
      type: 'FLAG_MANUAL_REVIEW',
      idempotencyKey: 'ord-dup-1',
      suggestedDeltaAmount: '-50.00',
      currency: 'USD',
      reasonCode: 'DUPLICATE_IN_ERP',
    });
  });

  it('9. decimal precision safety: classic IEEE-754 floating-point traps (0.1 + 0.2 vs 0.3) reconcile to exact 0.00 variance', () => {
    // Both per-key aggregation (two local sub-lines 0.1 + 0.2 vs single ERP line 0.3)
    // and cross-snapshot totals (0.1 + 0.2 vs 0.3, 0.07 + 0.14 vs 0.21) yield exact 0.00 variance.
    const result = reconcileSnapshots({
      config: { ...BASE_CONFIG, amountTolerance: '0.00', fxToleranceBps: 0 },
      localRecords: [
        makeRecord({ recordId: 'loc-1a', idempotencyKey: 'fp-trap-1', amount: '0.1' }),
        makeRecord({ recordId: 'loc-1b', idempotencyKey: 'fp-trap-1', amount: '0.2' }),
        makeRecord({ recordId: 'loc-2a', idempotencyKey: 'fp-trap-2', amount: '0.07' }),
        makeRecord({ recordId: 'loc-2b', idempotencyKey: 'fp-trap-2', amount: '0.14' }),
      ],
      erpRecords: [
        makeRecord({ recordId: 'erp-1', idempotencyKey: 'fp-trap-1', amount: '0.3' }),
        makeRecord({ recordId: 'erp-2', idempotencyKey: 'fp-trap-2', amount: '0.21' }),
      ],
      asOfTimestamp: AS_OF,
    });

    expect(result.summary.counts.MATCHED).toBe(2);
    expect(result.summary.totalLocalAmount).toBe('0.51');
    expect(result.summary.totalErpAmount).toBe('0.51');
    expect(result.summary.netVarianceAmount).toBe('0.00');
    expect(result.items.every((item) => item.varianceAmount === '0.00')).toBe(true);
    expect(result.actions).toHaveLength(0);
  });

  it('supports direction normalization (DEBIT/CREDIT vs signed amounts) and throws DomainValidationError on bad input', () => {
    const local = makeRecord({
      recordId: 'loc-ref',
      idempotencyKey: 'ref-1',
      recordType: 'REFUND',
      amount: '-25.50',
    });
    const erp = makeRecord({
      recordId: 'erp-ref',
      idempotencyKey: 'ref-1',
      recordType: 'REFUND',
      amount: '25.50',
      direction: 'CREDIT',
    });

    const result = reconcileSnapshots({
      config: BASE_CONFIG,
      localRecords: [local],
      erpRecords: [erp],
      asOfTimestamp: AS_OF,
    });

    expect(result.items[0]?.classification).toBe('MATCHED');
    expect(result.items[0]?.varianceAmount).toBe('0.00');
    expect(result.summary.totalLocalAmount).toBe('-25.50');
    expect(result.summary.totalErpAmount).toBe('-25.50');

    expect(() =>
      reconcileSnapshots({
        config: { ...BASE_CONFIG, amountTolerance: '-0.01' },
        localRecords: [],
        erpRecords: [],
        asOfTimestamp: AS_OF,
      }),
    ).toThrow(DomainValidationError);

    expect(() =>
      reconcileSnapshots({
        config: BASE_CONFIG,
        localRecords: [],
        erpRecords: [],
        asOfTimestamp: 'not-a-timestamp',
      }),
    ).toThrow(DomainValidationError);
  });
});
