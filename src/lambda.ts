import awsLambdaFastify from '@fastify/aws-lambda';
import type { APIGatewayProxyEvent, APIGatewayProxyEventV2, Context } from 'aws-lambda';
import { buildApp } from './api/app.js';

type LambdaEvent = APIGatewayProxyEvent | APIGatewayProxyEventV2;
type LambdaProxy = (event: LambdaEvent, context: Context) => Promise<unknown>;

let cachedProxyPromise: Promise<LambdaProxy> | undefined;

async function getLambdaProxy(): Promise<LambdaProxy> {
  if (!cachedProxyPromise) {
    cachedProxyPromise = (async () => {
      const app = buildApp({
        logger: false,
        enableDocs: false,
      });
      // Must come before ready(): it adds to the app, which Fastify refuses once started.
      const proxy = awsLambdaFastify(app) as unknown as LambdaProxy;
      await app.ready();
      return proxy;
    })();
  }
  return cachedProxyPromise;
}

export async function handler(event: LambdaEvent, context: Context): Promise<unknown> {
  const proxy = await getLambdaProxy();
  return proxy(event, context);
}
