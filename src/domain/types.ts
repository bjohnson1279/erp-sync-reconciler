export type LedgerRecordType =
  | 'ORDER'
  | 'REFUND'
  | 'PAYMENT'
  | 'CREDIT_MEMO'
  | 'ADJUSTMENT';

export type LedgerRecordStatus = 'POSTED' | 'PENDING' | 'VOIDED';

export type LedgerDirection = 'DEBIT' | 'CREDIT';

export interface ReconciliationConfig {
  /** Exact decimal string for absolute monetary rounding tolerance (e.g., "0.01"). */
  amountTolerance: string;
  /** Optional basis points tolerance for multi-currency or proportional variance (e.g., 25 bps = 0.25%). */
  fxToleranceBps?: number;
  /** Integer seconds before a missing record is flagged as drift rather than TIMING_LAG (e.g., 900). */
  timingLagGraceSeconds: number;
  /** ISO-4217 currency code (e.g., "USD"). */
  defaultCurrency: string;
  /** Whether to automatically emit compensating outbox actions (default: true). */
  autoEmitCompensatingEntries?: boolean;
}

export interface NormalizedReconciliationConfig {
  amountTolerance: string;
  fxToleranceBps?: number;
  timingLagGraceSeconds: number;
  defaultCurrency: string;
  autoEmitCompensatingEntries: boolean;
}

export interface LedgerRecord {
  /** Source-local primary key. */
  recordId: string;
  /** Composite correlation key shared across systems. */
  idempotencyKey: string;
  /** Transaction classification in the ledger. */
  recordType: LedgerRecordType;
  /** Exact decimal string (signed when direction is omitted, or normalized magnitude when direction is set). */
  amount: string;
  /** Optional ledger direction: DEBIT normalizes to +abs(amount), CREDIT normalizes to -abs(amount). */
  direction?: LedgerDirection;
  /** ISO-4217 currency code. */
  currency: string;
  /** ISO-8601 UTC timestamp when the record occurred. */
  occurredAt: string;
  /** Posting lifecycle status. */
  status: LedgerRecordStatus;
  /** ERP internal ID if already synced. */
  externalRef?: string;
  /** Arbitrary string dimensions (market, subsidiary, cost center, etc.). */
  metadata?: Record<string, string>;
}

export type DiscrepancyClassification =
  | 'MATCHED'
  | 'MATCHED_WITH_ROUNDING'
  | 'TIMING_LAG'
  | 'MISSING_IN_ERP'
  | 'MISSING_IN_LOCAL'
  | 'AMOUNT_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'STATUS_MISMATCH'
  | 'DUPLICATE_IN_ERP';

export const DISCREPANCY_CLASSIFICATIONS: readonly DiscrepancyClassification[] = [
  'MATCHED',
  'MATCHED_WITH_ROUNDING',
  'TIMING_LAG',
  'MISSING_IN_ERP',
  'MISSING_IN_LOCAL',
  'AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'STATUS_MISMATCH',
  'DUPLICATE_IN_ERP',
] as const;

export type ReconciliationActionType =
  | 'PUSH_TO_ERP'
  | 'VOID_IN_ERP'
  | 'POST_ROUNDING_ADJUSTMENT'
  | 'FLAG_MANUAL_REVIEW'
  | 'DEFER_FOR_RETRY';

export interface ReconciliationAction {
  /** Deterministic SHA-256 hex digest identifying this outbox action. */
  actionId: string;
  /** Pure outbox command descriptor (never performs I/O). */
  type: ReconciliationActionType;
  /** Correlation key of the affected transaction. */
  idempotencyKey: string;
  /** Exact decimal string delta suggested to bring ERP into alignment with local ledger. */
  suggestedDeltaAmount?: string;
  /** ISO-4217 currency code for the action. */
  currency: string;
  /** Machine-readable reason code explaining why the action was emitted. */
  reasonCode: string;
}

export interface ReconciliationItem {
  idempotencyKey: string;
  classification: DiscrepancyClassification;
  localRecord?: LedgerRecord;
  erpRecord?: LedgerRecord;
  duplicateErpRecords?: LedgerRecord[];
  varianceAmount?: string;
  varianceBps?: string;
  auditReason: string;
}

export interface AuditEntry {
  sequence: number;
  timestamp: string;
  event:
    | 'RECONCILIATION_STARTED'
    | 'ITEM_CLASSIFIED'
    | 'ACTION_EMITTED'
    | 'RECONCILIATION_COMPLETED';
  idempotencyKey?: string;
  classification?: DiscrepancyClassification;
  detail: string;
}

export type ClassificationCounts = Record<DiscrepancyClassification, number>;

export interface ReconciliationSummary {
  totalKeys: number;
  localRecordCount: number;
  erpRecordCount: number;
  counts: ClassificationCounts;
  totalLocalAmount: string;
  totalErpAmount: string;
  netVarianceAmount: string;
  currency: string;
}

export interface ReconciliationResult {
  reconciliationId: string;
  asOfTimestamp: string;
  summary: ReconciliationSummary;
  items: ReconciliationItem[];
  actions: ReconciliationAction[];
  auditTrail: AuditEntry[];
}

export interface ReconcileSnapshotsInput {
  config: ReconciliationConfig;
  localRecords: readonly LedgerRecord[];
  erpRecords: readonly LedgerRecord[];
  asOfTimestamp: string;
}

export class DomainValidationError extends Error {
  public readonly code: string;
  public readonly field?: string;

  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = 'DomainValidationError';
    this.code = code;
    this.field = field;
  }
}
