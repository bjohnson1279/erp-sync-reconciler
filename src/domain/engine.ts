import { Decimal } from 'decimal.js';
import {
  canonicalizeRecord,
  compareLedgerRecords,
  compareStrings,
  computeActionId,
  computeReconciliationId,
} from './canonical.js';
import {
  DISCREPANCY_CLASSIFICATIONS,
  DomainValidationError,
  type AuditEntry,
  type ClassificationCounts,
  type DiscrepancyClassification,
  type LedgerRecord,
  type NormalizedReconciliationConfig,
  type ReconcileSnapshotsInput,
  type ReconciliationAction,
  type ReconciliationActionType,
  type ReconciliationConfig,
  type ReconciliationItem,
  type ReconciliationResult,
} from './types.js';

const DECIMAL_ZERO = new Decimal(0);
const BPS_MULTIPLIER = new Decimal(10000);

function parseDecimal(raw: string, field: string): Decimal {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new DomainValidationError(
      'INVALID_DECIMAL',
      `${field} must be a non-empty decimal string`,
      field,
    );
  }
  let parsed: Decimal;
  try {
    parsed = new Decimal(raw.trim());
  } catch {
    throw new DomainValidationError(
      'INVALID_DECIMAL',
      `${field} is not a valid decimal number: "${raw}"`,
      field,
    );
  }
  if (!parsed.isFinite()) {
    throw new DomainValidationError(
      'NON_FINITE_DECIMAL',
      `${field} must be finite: "${raw}"`,
      field,
    );
  }
  return parsed;
}

function parseIsoTimestampMs(raw: string, field: string): number {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `${field} must be a non-empty ISO-8601 timestamp`,
      field,
    );
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new DomainValidationError(
      'INVALID_TIMESTAMP',
      `${field} is not a valid ISO-8601 timestamp: "${raw}"`,
      field,
    );
  }
  return parsed;
}

/**
 * Formats a Decimal with at least `minScale` fractional digits while preserving
 * any higher precision and normalizing -0 to 0.
 */
export function formatDecimal(value: Decimal, minScale = 2): string {
  const normalized = value.isZero() ? DECIMAL_ZERO : value;
  const scale = Math.max(minScale, normalized.decimalPlaces());
  return normalized.toFixed(scale);
}

/**
 * Resolves the signed monetary value of a LedgerRecord:
 * - If `direction` is omitted, uses the signed `amount` directly.
 * - If `direction === 'DEBIT'`, uses +abs(amount).
 * - If `direction === 'CREDIT'`, uses -abs(amount).
 */
export function resolveSignedAmount(record: LedgerRecord, fieldPrefix: string): Decimal {
  const raw = parseDecimal(record.amount, `${fieldPrefix}.amount`);
  if (record.direction === 'DEBIT') {
    return raw.abs();
  }
  if (record.direction === 'CREDIT') {
    return raw.abs().neg();
  }
  return raw;
}

function normalizeConfig(config: ReconciliationConfig): {
  normalized: NormalizedReconciliationConfig;
  amountToleranceDec: Decimal;
  fxToleranceBpsDec?: Decimal;
} {
  const amountToleranceDec = parseDecimal(config.amountTolerance, 'config.amountTolerance');
  if (amountToleranceDec.isNegative()) {
    throw new DomainValidationError(
      'INVALID_CONFIG',
      'config.amountTolerance must be non-negative',
      'config.amountTolerance',
    );
  }

  if (
    !Number.isInteger(config.timingLagGraceSeconds) ||
    config.timingLagGraceSeconds < 0
  ) {
    throw new DomainValidationError(
      'INVALID_CONFIG',
      'config.timingLagGraceSeconds must be a non-negative integer',
      'config.timingLagGraceSeconds',
    );
  }

  if (
    typeof config.defaultCurrency !== 'string' ||
    !/^[A-Za-z]{3}$/.test(config.defaultCurrency)
  ) {
    throw new DomainValidationError(
      'INVALID_CONFIG',
      'config.defaultCurrency must be a 3-letter ISO-4217 currency code',
      'config.defaultCurrency',
    );
  }

  let fxToleranceBpsDec: Decimal | undefined;
  if (config.fxToleranceBps !== undefined) {
    if (
      typeof config.fxToleranceBps !== 'number' ||
      !Number.isFinite(config.fxToleranceBps) ||
      config.fxToleranceBps < 0
    ) {
      throw new DomainValidationError(
        'INVALID_CONFIG',
        'config.fxToleranceBps must be a finite non-negative number',
        'config.fxToleranceBps',
      );
    }
    fxToleranceBpsDec = new Decimal(config.fxToleranceBps);
  }

  const normalized: NormalizedReconciliationConfig = {
    amountTolerance: formatDecimal(amountToleranceDec),
    timingLagGraceSeconds: config.timingLagGraceSeconds,
    defaultCurrency: config.defaultCurrency.toUpperCase(),
    autoEmitCompensatingEntries: config.autoEmitCompensatingEntries ?? true,
  };

  if (config.fxToleranceBps !== undefined) {
    normalized.fxToleranceBps = config.fxToleranceBps;
  }

  return { normalized, amountToleranceDec, fxToleranceBpsDec };
}

function createEmptyCounts(): ClassificationCounts {
  const counts = {} as ClassificationCounts;
  for (const classification of DISCREPANCY_CLASSIFICATIONS) {
    counts[classification] = 0;
  }
  return counts;
}

function computeVarianceBps(
  absVariance: Decimal,
  localAmount: Decimal,
  erpAmount: Decimal,
): Decimal | undefined {
  if (absVariance.isZero()) {
    return DECIMAL_ZERO;
  }
  const base = !localAmount.isZero()
    ? localAmount.abs()
    : !erpAmount.isZero()
      ? erpAmount.abs()
      : undefined;
  if (!base) {
    return undefined;
  }
  return absVariance.div(base).mul(BPS_MULTIPLIER);
}

/**
 * Pure, zero-I/O deterministic two-way snapshot reconciliation engine.
 *
 * Matches local commerce/ledger snapshots against ERP accounting snapshots by
 * `idempotencyKey`, classifies drift deterministically, computes exact monetary
 * variances using `decimal.js`, and emits deterministic compensating outbox actions.
 */
export function reconcileSnapshots(input: ReconcileSnapshotsInput): ReconciliationResult {
  const { config, localRecords, erpRecords, asOfTimestamp } = input;

  const asOfMs = parseIsoTimestampMs(asOfTimestamp, 'asOfTimestamp');
  const { normalized: normalizedConfig, amountToleranceDec, fxToleranceBpsDec } =
    normalizeConfig(config);

  // Validate and canonicalize records while preserving deterministic ordering.
  const canonicalLocal = localRecords.map((rec, idx) => {
    parseIsoTimestampMs(rec.occurredAt, `localRecords[${idx}].occurredAt`);
    resolveSignedAmount(rec, `localRecords[${idx}]`);
    return canonicalizeRecord(rec);
  });

  const canonicalErp = erpRecords.map((rec, idx) => {
    parseIsoTimestampMs(rec.occurredAt, `erpRecords[${idx}].occurredAt`);
    resolveSignedAmount(rec, `erpRecords[${idx}]`);
    return canonicalizeRecord(rec);
  });

  const reconciliationId = computeReconciliationId({
    config: normalizedConfig,
    asOfTimestamp,
    localRecords: canonicalLocal,
    erpRecords: canonicalErp,
  });

  // Group records by idempotencyKey in deterministic sorted order.
  const localByKey = new Map<string, LedgerRecord[]>();
  const erpByKey = new Map<string, LedgerRecord[]>();
  const allKeysSet = new Set<string>();

  let totalLocalAmount = DECIMAL_ZERO;
  let totalErpAmount = DECIMAL_ZERO;

  for (const record of canonicalLocal) {
    totalLocalAmount = totalLocalAmount.plus(resolveSignedAmount(record, 'localRecord'));
    allKeysSet.add(record.idempotencyKey);
    const list = localByKey.get(record.idempotencyKey);
    if (list) {
      list.push(record);
    } else {
      localByKey.set(record.idempotencyKey, [record]);
    }
  }

  for (const record of canonicalErp) {
    totalErpAmount = totalErpAmount.plus(resolveSignedAmount(record, 'erpRecord'));
    allKeysSet.add(record.idempotencyKey);
    const list = erpByKey.get(record.idempotencyKey);
    if (list) {
      list.push(record);
    } else {
      erpByKey.set(record.idempotencyKey, [record]);
    }
  }

  for (const list of localByKey.values()) {
    list.sort(compareLedgerRecords);
  }
  for (const list of erpByKey.values()) {
    list.sort(compareLedgerRecords);
  }

  const sortedKeys = Array.from(allKeysSet).sort(compareStrings);
  const counts = createEmptyCounts();
  const items: ReconciliationItem[] = [];
  const actions: ReconciliationAction[] = [];
  const auditTrail: AuditEntry[] = [];

  let sequence = 1;
  const pushAudit = (entry: Omit<AuditEntry, 'sequence' | 'timestamp'>): void => {
    auditTrail.push({
      sequence: sequence++,
      timestamp: asOfTimestamp,
      ...entry,
    });
  };

  const emitAction = (params: {
    type: ReconciliationActionType;
    idempotencyKey: string;
    suggestedDeltaAmount?: string;
    currency: string;
    reasonCode: string;
  }): void => {
    if (!normalizedConfig.autoEmitCompensatingEntries) {
      return;
    }
    const normalizedCurrency = params.currency.toUpperCase();
    const actionId = computeActionId({
      reconciliationId,
      type: params.type,
      idempotencyKey: params.idempotencyKey,
      suggestedDeltaAmount: params.suggestedDeltaAmount,
      currency: normalizedCurrency,
      reasonCode: params.reasonCode,
    });
    const action: ReconciliationAction = {
      actionId,
      type: params.type,
      idempotencyKey: params.idempotencyKey,
      currency: normalizedCurrency,
      reasonCode: params.reasonCode,
    };
    if (params.suggestedDeltaAmount !== undefined) {
      action.suggestedDeltaAmount = params.suggestedDeltaAmount;
    }
    actions.push(action);
    pushAudit({
      event: 'ACTION_EMITTED',
      idempotencyKey: params.idempotencyKey,
      detail: `Emitted ${params.type} (${params.reasonCode})${
        params.suggestedDeltaAmount !== undefined
          ? ` with delta ${params.suggestedDeltaAmount} ${normalizedCurrency}`
          : ''
      }`,
    });
  };

  pushAudit({
    event: 'RECONCILIATION_STARTED',
    detail: `Started reconciliation ${reconciliationId} with ${canonicalLocal.length} local record(s) and ${canonicalErp.length} ERP record(s) across ${sortedKeys.length} unique idempotency key(s).`,
  });

  for (const key of sortedKeys) {
    const localList = localByKey.get(key) ?? [];
    const erpList = erpByKey.get(key) ?? [];

    const primaryLocal = localList[0];
    const primaryErp = erpList[0];

    // Sum amounts per system for this key using exact Decimal arithmetic.
    const localSum = localList.reduce(
      (acc, rec) => acc.plus(resolveSignedAmount(rec, 'localRecord')),
      DECIMAL_ZERO,
    );
    const erpSum = erpList.reduce(
      (acc, rec) => acc.plus(resolveSignedAmount(rec, 'erpRecord')),
      DECIMAL_ZERO,
    );

    let classification: DiscrepancyClassification;
    let varianceAmount: string | undefined;
    let varianceBps: string | undefined;
    let auditReason: string;
    let duplicateErpRecords: LedgerRecord[] | undefined;

    // 1. Explicit duplicate detection in ERP takes top priority.
    if (erpList.length > 1) {
      classification = 'DUPLICATE_IN_ERP';
      duplicateErpRecords = erpList;

      const erpCurrencies = new Set(erpList.map((r) => r.currency));
      const allSameCurrency =
        erpCurrencies.size === 1 &&
        (primaryLocal === undefined || erpCurrencies.has(primaryLocal.currency));

      if (allSameCurrency) {
        const variance = primaryLocal ? localSum.minus(erpSum) : erpSum.neg();
        varianceAmount = formatDecimal(variance);
      }

      const actionCurrency =
        primaryLocal?.currency ?? primaryErp?.currency ?? normalizedConfig.defaultCurrency;
      auditReason = `Detected ${erpList.length} ERP records sharing idempotencyKey "${key}" (${erpList
        .map((r) => r.recordId)
        .join(', ')}).`;

      emitAction({
        type: 'FLAG_MANUAL_REVIEW',
        idempotencyKey: key,
        suggestedDeltaAmount: varianceAmount,
        currency: actionCurrency,
        reasonCode: 'DUPLICATE_IN_ERP',
      });
    } else if (primaryLocal !== undefined && primaryErp === undefined) {
      // 2. Present in local snapshot only -> check timing lag grace window.
      const occurredAtMs = Date.parse(primaryLocal.occurredAt);
      const ageSeconds = (asOfMs - occurredAtMs) / 1000;
      varianceAmount = formatDecimal(localSum);

      if (ageSeconds < normalizedConfig.timingLagGraceSeconds) {
        classification = 'TIMING_LAG';
        auditReason = `Local record "${primaryLocal.recordId}" missing in ERP, age ${Math.max(
          0,
          Math.floor(ageSeconds),
        )}s is within timingLagGraceSeconds (${normalizedConfig.timingLagGraceSeconds}s).`;

        emitAction({
          type: 'DEFER_FOR_RETRY',
          idempotencyKey: key,
          suggestedDeltaAmount: varianceAmount,
          currency: primaryLocal.currency,
          reasonCode: 'WITHIN_TIMING_LAG_GRACE_WINDOW',
        });
      } else {
        classification = 'MISSING_IN_ERP';
        auditReason = `Local record "${primaryLocal.recordId}" missing in ERP beyond grace window (age ${Math.floor(
          ageSeconds,
        )}s >= ${normalizedConfig.timingLagGraceSeconds}s).`;

        emitAction({
          type: 'PUSH_TO_ERP',
          idempotencyKey: key,
          suggestedDeltaAmount: varianceAmount,
          currency: primaryLocal.currency,
          reasonCode: 'MISSING_IN_ERP_BEYOND_GRACE_WINDOW',
        });
      }
    } else if (primaryLocal === undefined && primaryErp !== undefined) {
      // 3. Present in ERP snapshot only -> timing lag if within grace window, else orphaned ERP record.
      const occurredAtMs = Date.parse(primaryErp.occurredAt);
      const ageSeconds = (asOfMs - occurredAtMs) / 1000;
      varianceAmount = formatDecimal(erpSum.neg());

      if (ageSeconds < normalizedConfig.timingLagGraceSeconds) {
        classification = 'TIMING_LAG';
        auditReason = `ERP record "${primaryErp.recordId}" missing in local snapshot, age ${Math.max(
          0,
          Math.floor(ageSeconds),
        )}s is within timingLagGraceSeconds (${normalizedConfig.timingLagGraceSeconds}s).`;

        emitAction({
          type: 'DEFER_FOR_RETRY',
          idempotencyKey: key,
          suggestedDeltaAmount: varianceAmount,
          currency: primaryErp.currency,
          reasonCode: 'ERP_ONLY_WITHIN_TIMING_LAG_GRACE_WINDOW',
        });
      } else {
        classification = 'MISSING_IN_LOCAL';
        auditReason = `Orphaned ERP record "${primaryErp.recordId}" has no corresponding local record (age ${Math.floor(
          ageSeconds,
        )}s >= ${normalizedConfig.timingLagGraceSeconds}s).`;

        emitAction({
          type: 'FLAG_MANUAL_REVIEW',
          idempotencyKey: key,
          suggestedDeltaAmount: varianceAmount,
          currency: primaryErp.currency,
          reasonCode: 'ORPHANED_ERP_RECORD',
        });
      }
    } else if (primaryLocal !== undefined && primaryErp !== undefined) {
      // 4. Present in both snapshots -> check currency, status, then exact/tolerant amount.
      if (primaryLocal.currency !== primaryErp.currency) {
        classification = 'CURRENCY_MISMATCH';
        auditReason = `Currency mismatch for "${key}": local is ${primaryLocal.currency} vs ERP ${primaryErp.currency}.`;

        emitAction({
          type: 'FLAG_MANUAL_REVIEW',
          idempotencyKey: key,
          currency: primaryLocal.currency,
          reasonCode: 'CURRENCY_MISMATCH',
        });
      } else if (primaryLocal.status !== primaryErp.status) {
        classification = 'STATUS_MISMATCH';
        const variance = localSum.minus(erpSum);
        varianceAmount = formatDecimal(variance);
        const bpsDec = computeVarianceBps(variance.abs(), localSum, erpSum);
        if (bpsDec !== undefined) {
          varianceBps = formatDecimal(bpsDec, 2);
        }

        auditReason = `Status mismatch for "${key}": local status is ${primaryLocal.status} while ERP status is ${primaryErp.status}.`;

        if (primaryLocal.status === 'VOIDED' && primaryErp.status !== 'VOIDED') {
          emitAction({
            type: 'VOID_IN_ERP',
            idempotencyKey: key,
            suggestedDeltaAmount: formatDecimal(erpSum.neg()),
            currency: primaryLocal.currency,
            reasonCode: 'LOCAL_VOIDED_ERP_ACTIVE',
          });
        } else {
          emitAction({
            type: 'FLAG_MANUAL_REVIEW',
            idempotencyKey: key,
            suggestedDeltaAmount: varianceAmount,
            currency: primaryLocal.currency,
            reasonCode: 'STATUS_MISMATCH',
          });
        }
      } else {
        const variance = localSum.minus(erpSum);
        const absVariance = variance.abs();
        varianceAmount = formatDecimal(variance);
        const bpsDec = computeVarianceBps(absVariance, localSum, erpSum);
        if (bpsDec !== undefined) {
          varianceBps = formatDecimal(bpsDec, 2);
        }

        if (absVariance.isZero()) {
          classification = 'MATCHED';
          auditReason = `Exact match for "${key}" (${formatDecimal(localSum)} ${primaryLocal.currency}, status ${primaryLocal.status}).`;
        } else {
          const withinAmountTolerance = absVariance.lte(amountToleranceDec);
          const withinFxTolerance =
            fxToleranceBpsDec !== undefined &&
            bpsDec !== undefined &&
            bpsDec.lte(fxToleranceBpsDec);

          if (withinAmountTolerance || withinFxTolerance) {
            classification = 'MATCHED_WITH_ROUNDING';
            const toleranceReason = withinAmountTolerance
              ? `within amountTolerance (${normalizedConfig.amountTolerance})`
              : `within fxToleranceBps (${normalizedConfig.fxToleranceBps} bps)`;
            auditReason = `Matched with rounding variance ${varianceAmount} ${primaryLocal.currency}${
              varianceBps !== undefined ? ` (${varianceBps} bps)` : ''
            }, ${toleranceReason}.`;

            emitAction({
              type: 'POST_ROUNDING_ADJUSTMENT',
              idempotencyKey: key,
              suggestedDeltaAmount: varianceAmount,
              currency: primaryLocal.currency,
              reasonCode: withinAmountTolerance
                ? 'ROUNDING_WITHIN_AMOUNT_TOLERANCE'
                : 'ROUNDING_WITHIN_FX_TOLERANCE_BPS',
            });
          } else {
            classification = 'AMOUNT_MISMATCH';
            auditReason = `Amount variance ${varianceAmount} ${primaryLocal.currency}${
              varianceBps !== undefined ? ` (${varianceBps} bps)` : ''
            } exceeds configured tolerance (amountTolerance=${normalizedConfig.amountTolerance}${
              normalizedConfig.fxToleranceBps !== undefined
                ? `, fxToleranceBps=${normalizedConfig.fxToleranceBps}`
                : ''
            }).`;

            emitAction({
              type: 'FLAG_MANUAL_REVIEW',
              idempotencyKey: key,
              suggestedDeltaAmount: varianceAmount,
              currency: primaryLocal.currency,
              reasonCode: 'AMOUNT_VARIANCE_EXCEEDS_TOLERANCE',
            });
          }
        }
      }
    } else {
      // Unreachable given allKeysSet is union of localByKey and erpByKey.
      continue;
    }

    counts[classification] += 1;

    const item: ReconciliationItem = {
      idempotencyKey: key,
      classification,
      auditReason,
    };
    if (primaryLocal !== undefined) {
      item.localRecord = primaryLocal;
    }
    if (primaryErp !== undefined) {
      item.erpRecord = primaryErp;
    }
    if (duplicateErpRecords !== undefined) {
      item.duplicateErpRecords = duplicateErpRecords;
    }
    if (varianceAmount !== undefined) {
      item.varianceAmount = varianceAmount;
    }
    if (varianceBps !== undefined) {
      item.varianceBps = varianceBps;
    }

    items.push(item);

    pushAudit({
      event: 'ITEM_CLASSIFIED',
      idempotencyKey: key,
      classification,
      detail: auditReason,
    });
  }

  const netVariance = totalLocalAmount.minus(totalErpAmount);
  const formattedLocalTotal = formatDecimal(totalLocalAmount);
  const formattedErpTotal = formatDecimal(totalErpAmount);
  const formattedNetVariance = formatDecimal(netVariance);

  pushAudit({
    event: 'RECONCILIATION_COMPLETED',
    detail: `Completed reconciliation ${reconciliationId}: totalLocal=${formattedLocalTotal}, totalErp=${formattedErpTotal}, netVariance=${formattedNetVariance} ${normalizedConfig.defaultCurrency}, actions=${actions.length}.`,
  });

  return {
    reconciliationId,
    asOfTimestamp,
    summary: {
      totalKeys: sortedKeys.length,
      localRecordCount: canonicalLocal.length,
      erpRecordCount: canonicalErp.length,
      counts,
      totalLocalAmount: formattedLocalTotal,
      totalErpAmount: formattedErpTotal,
      netVarianceAmount: formattedNetVariance,
      currency: normalizedConfig.defaultCurrency,
    },
    items,
    actions,
    auditTrail,
  };
}
