# erp-sync-reconciler

Deterministic reconciliation of order records against ERP snapshots in TypeScript

Pure, zero-I/O deterministic TypeScript engine and multi-target service for two-way ledger and ERP snapshot reconciliation—diffing local commerce/order records against ERP/accounting records (e.g., NetSuite, QuickBooks), classifying drift with exact decimal arithmetic, and emitting deterministic compensating outbox actions.

## Architecture & Zero-I/O Boundary

`erp-sync-reconciler` follows the single-core, four-target architecture:

- **Strict Zero-I/O Domain Core (`src/domain/`):** Imports **only** `decimal.js`, `node:crypto`, and internal `./` domain modules. No HTTP clients, databases, filesystem access, environment variables, `Date.now()`, `Math.random()`, timers, or `zod`. Enforced automatically in Vitest (`tests/zero-io-boundary.test.ts`).
- **Lightweight Library Packaging:** `fastify`, `@fastify/swagger`, `@fastify/swagger-ui`, `fastify-type-provider-zod`, and `@fastify/aws-lambda` live in `optionalDependencies` so library consumers importing `"erp-sync-reconciler"` never pull in HTTP or Lambda runtimes.
- **Exact Monetary Precision:** All totals, variances (`local - erp`), and basis-point (`bps`) calculations execute via `decimal.js`—eliminating IEEE-754 floating-point drift (`0.1 + 0.2 === 0.30`).
- **Deterministic Hashing & Ordering:** Input arrays and metadata keys are canonicalized and sorted before diffing and SHA-256 hashing, producing identical `reconciliationId`, `actionId`, `items`, `actions`, and `auditTrail` regardless of input order.

### Reconciliation Flow

```mermaid
flowchart LR
  A["Local Snapshot + ERP Snapshot + Config"] --> B["Canonical Matcher + Exact Decimal Diff"]
  B --> C["Discrepancies + Outbox Actions"]
  B --> D["SHA-256 reconciliationId + Ordered Audit Trail"]
```

## Discrepancy Classifications & Outbox Actions

| Classification | Condition | Emitted Outbox Action (`autoEmitCompensatingEntries: true`) |
| --- | --- | --- |
| `MATCHED` | Same currency, status, and exact `0.00` variance | *(none)* |
| `MATCHED_WITH_ROUNDING` | Non-zero variance within `amountTolerance` or `fxToleranceBps` | `POST_ROUNDING_ADJUSTMENT` |
| `TIMING_LAG` | Missing in one system, record age `< timingLagGraceSeconds` | `DEFER_FOR_RETRY` |
| `MISSING_IN_ERP` | Local-only record with age `>= timingLagGraceSeconds` | `PUSH_TO_ERP` |
| `MISSING_IN_LOCAL` | ERP-only orphaned record with age `>= timingLagGraceSeconds` | `FLAG_MANUAL_REVIEW` |
| `AMOUNT_MISMATCH` | Variance exceeds both `amountTolerance` and `fxToleranceBps` | `FLAG_MANUAL_REVIEW` |
| `CURRENCY_MISMATCH` | Matching `idempotencyKey` with differing ISO-4217 currencies | `FLAG_MANUAL_REVIEW` |
| `STATUS_MISMATCH` | Differing statuses (e.g., `VOIDED` locally, `POSTED` in ERP) | `VOID_IN_ERP` (local `VOIDED`) or `FLAG_MANUAL_REVIEW` |
| `DUPLICATE_IN_ERP` | Multiple ERP records share the same `idempotencyKey` | `FLAG_MANUAL_REVIEW` |

## Sample Request & Response (`POST /v1/reconcile`)

### Request

```json
{
  "config": {
    "amountTolerance": "0.01",
    "fxToleranceBps": 25,
    "timingLagGraceSeconds": 900,
    "defaultCurrency": "USD",
    "autoEmitCompensatingEntries": true
  },
  "asOfTimestamp": "2026-06-15T12:00:00.000Z",
  "localRecords": [
    {
      "recordId": "loc-100",
      "idempotencyKey": "order-100",
      "recordType": "ORDER",
      "amount": "100.00",
      "currency": "USD",
      "occurredAt": "2026-06-15T11:00:00.000Z",
      "status": "POSTED"
    },
    {
      "recordId": "loc-101",
      "idempotencyKey": "order-101",
      "recordType": "ORDER",
      "amount": "50.00",
      "currency": "USD",
      "occurredAt": "2026-06-15T11:55:00.000Z",
      "status": "POSTED"
    }
  ],
  "erpRecords": [
    {
      "recordId": "erp-100",
      "idempotencyKey": "order-100",
      "recordType": "ORDER",
      "amount": "100.01",
      "currency": "USD",
      "occurredAt": "2026-06-15T11:01:00.000Z",
      "status": "POSTED",
      "externalRef": "NS-100"
    }
  ]
}
```

### Response (`200 OK`)

```json
{
  "reconciliationId": "<64-char-sha256-hex>",
  "asOfTimestamp": "2026-06-15T12:00:00.000Z",
  "summary": {
    "totalKeys": 2,
    "localRecordCount": 2,
    "erpRecordCount": 1,
    "counts": {
      "MATCHED": 0,
      "MATCHED_WITH_ROUNDING": 1,
      "TIMING_LAG": 1,
      "MISSING_IN_ERP": 0,
      "MISSING_IN_LOCAL": 0,
      "AMOUNT_MISMATCH": 0,
      "CURRENCY_MISMATCH": 0,
      "STATUS_MISMATCH": 0,
      "DUPLICATE_IN_ERP": 0
    },
    "totalLocalAmount": "150.00",
    "totalErpAmount": "100.01",
    "netVarianceAmount": "49.99",
    "currency": "USD"
  },
  "items": [
    {
      "idempotencyKey": "order-100",
      "classification": "MATCHED_WITH_ROUNDING",
      "varianceAmount": "-0.01",
      "varianceBps": "1.00",
      "auditReason": "Matched with rounding variance -0.01 USD (1.00 bps), within amountTolerance (0.01)."
    },
    {
      "idempotencyKey": "order-101",
      "classification": "TIMING_LAG",
      "varianceAmount": "50.00",
      "auditReason": "Local record \"loc-101\" missing in ERP, age 300s is within timingLagGraceSeconds (900s)."
    }
  ],
  "actions": [
    {
      "actionId": "<64-char-sha256-hex>",
      "type": "POST_ROUNDING_ADJUSTMENT",
      "idempotencyKey": "order-100",
      "suggestedDeltaAmount": "-0.01",
      "currency": "USD",
      "reasonCode": "ROUNDING_WITHIN_AMOUNT_TOLERANCE"
    },
    {
      "actionId": "<64-char-sha256-hex>",
      "type": "DEFER_FOR_RETRY",
      "idempotencyKey": "order-101",
      "suggestedDeltaAmount": "50.00",
      "currency": "USD",
      "reasonCode": "WITHIN_TIMING_LAG_GRACE_WINDOW"
    }
  ],
  "auditTrail": [
    {
      "sequence": 1,
      "timestamp": "2026-06-15T12:00:00.000Z",
      "event": "RECONCILIATION_STARTED",
      "detail": "Started reconciliation ..."
    }
  ]
}
```

Validation errors return RFC 7807 `application/problem+json` (`400` for schema errors, `422` for domain validation errors).

## Four Deployment Targets

### 1. ESM Library Import

Subpath exports in `package.json`:
- `"erp-sync-reconciler"` → pure domain engine (`dist/domain/index.js`)
- `"erp-sync-reconciler/schemas"` → Zod OpenAPI 3.1 schemas (`dist/schemas/index.js`)
- `"erp-sync-reconciler/api"` → Fastify `buildApp` factory (`dist/api/app.js`)

```ts
import { reconcileSnapshots } from 'erp-sync-reconciler';
import { ReconcileSnapshotsRequestSchema } from 'erp-sync-reconciler/schemas';

const input = ReconcileSnapshotsRequestSchema.parse(payload);
const result = reconcileSnapshots(input);
```

### 2. Standalone Node.js Server

```bash
npm ci
npm run build
PORT=3000 HOST=0.0.0.0 ENABLE_DOCS=true npm start
```

Endpoints:
- `GET /health`
- `POST /v1/reconcile`
- `GET /docs` and `GET /docs/json` (OpenAPI 3.1 UI & JSON when `ENABLE_DOCS !== 'false'`)

Supports graceful shutdown on `SIGINT` and `SIGTERM`.

### 3. Multi-Stage Docker Container (Node 24 Alpine)

```bash
docker build -t erp-sync-reconciler:latest .
docker run --rm -p 3000:3000 -e ENABLE_DOCS=true erp-sync-reconciler:latest
```

### 4. AWS Lambda Adapter

`dist/lambda.js` exports `handler`, lazily initializing and caching `awsLambdaFastify(app)` with `enableDocs: false` to minimize cold-start latency:

- **Handler:** `dist/lambda.handler`
- **Runtime:** `nodejs24.x`

## Local Development & Verification

```bash
npm ci
npm run typecheck
npm test
npm run build
```
