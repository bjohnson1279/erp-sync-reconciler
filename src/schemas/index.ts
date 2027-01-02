import { z } from 'zod';

export const DecimalStringSchema = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/, 'Must be a valid base-10 decimal string');

export const NonNegativeDecimalStringSchema = z
  .string()
  .regex(/^\d+(\.\d+)?$/, 'Must be a valid non-negative base-10 decimal string');

export const CurrencyCodeSchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Must be an uppercase 3-letter ISO-4217 currency code');

// Zod 4's own check requires seconds. The API has always accepted timestamps
// without them (2026-01-02T00:00Z), so allow both forms.
const TimestampWithSeconds = z.iso.datetime({ offset: true });
const TimestampWithoutSeconds = z.iso.datetime({ offset: true, precision: -1 });

export const IsoTimestampSchema = z
  .stringFormat(
    'date-time',
    (value) =>
      TimestampWithSeconds.safeParse(value).success ||
      TimestampWithoutSeconds.safeParse(value).success,
    { error: 'Must be a valid ISO-8601 timestamp with UTC or offset' },
  )
  .meta({ format: 'date-time' });

export const LedgerRecordTypeSchema = z.enum([
  'ORDER',
  'REFUND',
  'PAYMENT',
  'CREDIT_MEMO',
  'ADJUSTMENT',
]);

export const LedgerRecordStatusSchema = z.enum(['POSTED', 'PENDING', 'VOIDED']);

export const LedgerDirectionSchema = z.enum(['DEBIT', 'CREDIT']);

export const DiscrepancyClassificationSchema = z.enum([
  'MATCHED',
  'MATCHED_WITH_ROUNDING',
  'TIMING_LAG',
  'MISSING_IN_ERP',
  'MISSING_IN_LOCAL',
  'AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'STATUS_MISMATCH',
  'DUPLICATE_IN_ERP',
]);

export const ReconciliationActionTypeSchema = z.enum([
  'PUSH_TO_ERP',
  'VOID_IN_ERP',
  'POST_ROUNDING_ADJUSTMENT',
  'FLAG_MANUAL_REVIEW',
  'DEFER_FOR_RETRY',
]);

export const ReconciliationConfigSchema = z
  .object({
    amountTolerance: NonNegativeDecimalStringSchema.describe(
      'Absolute monetary rounding tolerance as an exact decimal string (e.g., "0.01").',
    ),
    fxToleranceBps: z
      .number()
      .finite()
      .nonnegative()
      .optional()
      .describe('Optional basis-points tolerance for multi-currency or proportional variance (e.g., 25).'),
    timingLagGraceSeconds: z
      .number()
      .int()
      .nonnegative()
      .describe('Seconds before a missing record is classified as drift rather than TIMING_LAG.'),
    defaultCurrency: CurrencyCodeSchema.describe('Default ISO-4217 currency code (e.g., "USD").'),
    autoEmitCompensatingEntries: z
      .boolean()
      .optional()
      .default(true)
      .describe('Whether to automatically emit compensating outbox actions.'),
  })
  .strict();

export const LedgerRecordSchema = z
  .object({
    recordId: z.string().min(1).describe('Source-local primary key.'),
    idempotencyKey: z.string().min(1).describe('Composite correlation key shared across systems.'),
    recordType: LedgerRecordTypeSchema,
    amount: DecimalStringSchema.describe(
      'Exact decimal string (signed when direction is omitted, or normalized magnitude with direction).',
    ),
    direction: LedgerDirectionSchema.optional(),
    currency: CurrencyCodeSchema,
    occurredAt: IsoTimestampSchema,
    status: LedgerRecordStatusSchema,
    externalRef: z.string().min(1).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const ReconcileSnapshotsRequestSchema = z
  .object({
    config: ReconciliationConfigSchema,
    localRecords: z.array(LedgerRecordSchema),
    erpRecords: z.array(LedgerRecordSchema),
    asOfTimestamp: IsoTimestampSchema,
  })
  .strict();

export const ReconciliationActionSchema = z.object({
  actionId: z.string().regex(/^[a-f0-9]{64}$/),
  type: ReconciliationActionTypeSchema,
  idempotencyKey: z.string().min(1),
  suggestedDeltaAmount: DecimalStringSchema.optional(),
  currency: CurrencyCodeSchema,
  reasonCode: z.string().min(1),
});

export const ReconciliationItemSchema = z.object({
  idempotencyKey: z.string().min(1),
  classification: DiscrepancyClassificationSchema,
  localRecord: LedgerRecordSchema.optional(),
  erpRecord: LedgerRecordSchema.optional(),
  duplicateErpRecords: z.array(LedgerRecordSchema).optional(),
  varianceAmount: DecimalStringSchema.optional(),
  varianceBps: NonNegativeDecimalStringSchema.optional(),
  auditReason: z.string().min(1),
});

export const AuditEntrySchema = z.object({
  sequence: z.number().int().positive(),
  timestamp: IsoTimestampSchema,
  event: z.enum([
    'RECONCILIATION_STARTED',
    'ITEM_CLASSIFIED',
    'ACTION_EMITTED',
    'RECONCILIATION_COMPLETED',
  ]),
  idempotencyKey: z.string().min(1).optional(),
  classification: DiscrepancyClassificationSchema.optional(),
  detail: z.string().min(1),
});

export const ClassificationCountsSchema = z.object({
  MATCHED: z.number().int().nonnegative(),
  MATCHED_WITH_ROUNDING: z.number().int().nonnegative(),
  TIMING_LAG: z.number().int().nonnegative(),
  MISSING_IN_ERP: z.number().int().nonnegative(),
  MISSING_IN_LOCAL: z.number().int().nonnegative(),
  AMOUNT_MISMATCH: z.number().int().nonnegative(),
  CURRENCY_MISMATCH: z.number().int().nonnegative(),
  STATUS_MISMATCH: z.number().int().nonnegative(),
  DUPLICATE_IN_ERP: z.number().int().nonnegative(),
});

export const ReconciliationSummarySchema = z.object({
  totalKeys: z.number().int().nonnegative(),
  localRecordCount: z.number().int().nonnegative(),
  erpRecordCount: z.number().int().nonnegative(),
  counts: ClassificationCountsSchema,
  totalLocalAmount: DecimalStringSchema,
  totalErpAmount: DecimalStringSchema,
  netVarianceAmount: DecimalStringSchema,
  currency: CurrencyCodeSchema,
});

export const ReconciliationResultSchema = z.object({
  reconciliationId: z.string().regex(/^[a-f0-9]{64}$/),
  asOfTimestamp: IsoTimestampSchema,
  summary: ReconciliationSummarySchema,
  items: z.array(ReconciliationItemSchema),
  actions: z.array(ReconciliationActionSchema),
  auditTrail: z.array(AuditEntrySchema),
});

export const ProblemDetailsSchema = z.object({
  type: z.string().url(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  instance: z.string().optional(),
  errors: z
    .array(
      z.object({
        field: z.string().optional(),
        code: z.string().optional(),
        message: z.string(),
      }),
    )
    .optional(),
});

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('erp-sync-reconciler'),
  version: z.string(),
});

export type ReconciliationConfigDto = z.infer<typeof ReconciliationConfigSchema>;
export type LedgerRecordDto = z.infer<typeof LedgerRecordSchema>;
export type ReconcileSnapshotsRequestDto = z.infer<typeof ReconcileSnapshotsRequestSchema>;
export type ReconciliationResultDto = z.infer<typeof ReconciliationResultSchema>;
export type ProblemDetailsDto = z.infer<typeof ProblemDetailsSchema>;
