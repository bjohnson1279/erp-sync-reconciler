import type { APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { handler } from '../src/lambda.js';

function event(method: string, path: string, body?: unknown): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: '',
    headers: { 'content-type': 'application/json' },
    requestContext: { http: { method, path } },
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

async function call(...args: Parameters<typeof event>) {
  return (await handler(event(...args), {} as Context)) as { statusCode: number; body: string };
}

describe('Lambda handler', () => {
  it('serves the health check', async () => {
    const res = await call('GET', '/health');
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).status).toBe('ok');
  });

  it('reconciles a posted snapshot', async () => {
    const res = await call('POST', '/v1/reconcile', {
      config: { amountTolerance: '0.01', timingLagGraceSeconds: 60, defaultCurrency: 'USD' },
      asOfTimestamp: '2026-01-02T00:00:00Z',
      localRecords: [],
      erpRecords: [],
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).summary.totalKeys).toBe(0);
  });

  it('does not serve the docs', async () => {
    expect((await call('GET', '/docs/json')).statusCode).toBe(404);
  });
});
