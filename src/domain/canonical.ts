import { createHash } from 'node:crypto';
import type {
  LedgerRecord,
  NormalizedReconciliationConfig,
  ReconciliationActionType,
} from './types.js';

/**
 * Deterministic code-unit string comparator independent of OS/ICU locale.
 */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Pure canonical JSON serializer:
 * - Object keys are sorted lexicographically by UTF-16 code unit.
 * - Object properties with `undefined` values are omitted.
 * - Arrays preserve their element order (callers sort collections before serializing).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }

  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'number' || valueType === 'string') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const serializedElements = value.map((element) =>
      element === undefined ? 'null' : canonicalJson(element),
    );
    return `[${serializedElements.join(',')}]`;
  }

  if (valueType === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort(compareStrings);
    const entries: string[] = [];
    for (const key of sortedKeys) {
      const propValue = record[key];
      if (propValue === undefined) {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalJson(propValue)}`);
    }
    return `{${entries.join(',')}}`;
  }

  return JSON.stringify(value);
}

/**
 * Computes a deterministic lowercase hex SHA-256 digest of the canonical JSON
 * representation of any serializable value.
 */
export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * Deterministic total ordering for LedgerRecord values so snapshots hash and
 * sort identically regardless of upstream query/array ordering.
 */
export function compareLedgerRecords(a: LedgerRecord, b: LedgerRecord): number {
  return (
    compareStrings(a.idempotencyKey, b.idempotencyKey) ||
    compareStrings(a.recordId, b.recordId) ||
    compareStrings(a.occurredAt, b.occurredAt) ||
    compareStrings(a.recordType, b.recordType) ||
    compareStrings(a.currency.toUpperCase(), b.currency.toUpperCase()) ||
    compareStrings(a.amount, b.amount) ||
    compareStrings(a.direction ?? '', b.direction ?? '') ||
    compareStrings(a.status, b.status) ||
    compareStrings(a.externalRef ?? '', b.externalRef ?? '') ||
    compareStrings(canonicalJson(a.metadata ?? {}), canonicalJson(b.metadata ?? {}))
  );
}

/**
 * Produces a canonicalized copy of a LedgerRecord for hashing.
 */
export function canonicalizeRecord(record: LedgerRecord): LedgerRecord {
  const result: LedgerRecord = {
    recordId: record.recordId,
    idempotencyKey: record.idempotencyKey,
    recordType: record.recordType,
    amount: record.amount,
    currency: record.currency.toUpperCase(),
    occurredAt: record.occurredAt,
    status: record.status,
  };

  if (record.direction !== undefined) {
    result.direction = record.direction;
  }
  if (record.externalRef !== undefined) {
    result.externalRef = record.externalRef;
  }
  if (record.metadata !== undefined) {
    const sortedMeta: Record<string, string> = {};
    for (const key of Object.keys(record.metadata).sort(compareStrings)) {
      const val = record.metadata[key];
      if (val !== undefined) {
        sortedMeta[key] = val;
      }
    }
    result.metadata = sortedMeta;
  }

  return result;
}

export interface ReconciliationHashPayload {
  config: NormalizedReconciliationConfig;
  asOfTimestamp: string;
  localRecords: readonly LedgerRecord[];
  erpRecords: readonly LedgerRecord[];
}

/**
 * Computes a deterministic SHA-256 reconciliationId independent of input
 * array ordering or object key ordering.
 */
export function computeReconciliationId(payload: ReconciliationHashPayload): string {
  const sortedLocal = [...payload.localRecords]
    .map(canonicalizeRecord)
    .sort(compareLedgerRecords);
  const sortedErp = [...payload.erpRecords]
    .map(canonicalizeRecord)
    .sort(compareLedgerRecords);

  return sha256Canonical({
    version: 1,
    config: payload.config,
    asOfTimestamp: payload.asOfTimestamp,
    localRecords: sortedLocal,
    erpRecords: sortedErp,
  });
}

export interface ActionHashPayload {
  reconciliationId: string;
  type: ReconciliationActionType;
  idempotencyKey: string;
  suggestedDeltaAmount?: string;
  currency: string;
  reasonCode: string;
}

/**
 * Computes a deterministic SHA-256 actionId for an outbox compensating action.
 */
export function computeActionId(payload: ActionHashPayload): string {
  return sha256Canonical({
    reconciliationId: payload.reconciliationId,
    type: payload.type,
    idempotencyKey: payload.idempotencyKey,
    suggestedDeltaAmount: payload.suggestedDeltaAmount,
    currency: payload.currency.toUpperCase(),
    reasonCode: payload.reasonCode,
  });
}
