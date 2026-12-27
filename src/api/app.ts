import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { DomainValidationError, reconcileSnapshots } from '../domain/index.js';
import {
  HealthResponseSchema,
  ProblemDetailsSchema,
  ReconcileSnapshotsRequestSchema,
  ReconciliationResultSchema,
} from '../schemas/index.js';

export interface BuildAppOptions {
  logger?: FastifyServerOptions['logger'];
  enableDocs?: boolean;
}

const SERVICE_NAME = 'erp-sync-reconciler';
const SERVICE_VERSION = '1.0.0';

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const enableDocs = options.enableDocs ?? process.env.ENABLE_DOCS !== 'false';

  const app = Fastify({
    logger: options.logger ?? false,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  if (enableDocs) {
    app.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'ERP Sync Reconciler API',
          description:
            'Pure, zero-I/O deterministic engine for two-way ledger and ERP snapshot reconciliation.',
          version: SERVICE_VERSION,
        },
        tags: [
          { name: 'System', description: 'Health and operational endpoints' },
          { name: 'Reconciliation', description: 'Deterministic ledger/ERP snapshot reconciliation' },
        ],
      },
      transform: jsonSchemaTransform,
    });

    app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: false,
      },
    });
  }

  app.setErrorHandler((error, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      const issues = error.validation.map((item) => ({
        field: item.instancePath ? item.instancePath.replace(/^\//, '').replace(/\//g, '.') : undefined,
        code: item.keyword ?? 'validation_error',
        message: item.message ?? 'Invalid value',
      }));

      return reply
        .status(400)
        .type('application/problem+json')
        .send({
          type: 'https://erp-sync-reconciler.dev/problems/validation-error',
          title: 'Validation Error',
          status: 400,
          detail: 'One or more request parameters failed schema validation.',
          instance: request.url,
          errors: issues,
        });
    }

    if (error instanceof DomainValidationError) {
      return reply
        .status(422)
        .type('application/problem+json')
        .send({
          type: 'https://erp-sync-reconciler.dev/problems/domain-validation-error',
          title: 'Unprocessable Entity',
          status: 422,
          detail: error.message,
          instance: request.url,
          errors: [
            {
              field: error.field,
              code: error.code,
              message: error.message,
            },
          ],
        });
    }

    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number' &&
      (error as { statusCode: number }).statusCode >= 400 &&
      (error as { statusCode: number }).statusCode < 600
        ? (error as { statusCode: number }).statusCode
        : 500;

    return reply
      .status(statusCode)
      .type('application/problem+json')
      .send({
        type:
          statusCode === 400
            ? 'https://erp-sync-reconciler.dev/problems/bad-request'
            : 'https://erp-sync-reconciler.dev/problems/internal-error',
        title: statusCode === 400 ? 'Bad Request' : 'Internal Server Error',
        status: statusCode,
        detail:
          statusCode >= 500
            ? 'An unexpected error occurred while processing the reconciliation request.'
            : error instanceof Error
              ? error.message
              : 'Request could not be processed.',
        instance: request.url,
      });
  });

  app.register(async (instance) => {
    const typedApp = instance.withTypeProvider<ZodTypeProvider>();

    typedApp.get(
      '/health',
      {
        schema: {
          tags: ['System'],
          summary: 'Service health check',
          response: {
            200: HealthResponseSchema,
          },
        },
      },
      async () => ({
        status: 'ok' as const,
        service: SERVICE_NAME as 'erp-sync-reconciler',
        version: SERVICE_VERSION,
      }),
    );

    typedApp.post(
      '/v1/reconcile',
      {
        schema: {
          tags: ['Reconciliation'],
          summary: 'Reconcile local commerce snapshot against ERP snapshot',
          body: ReconcileSnapshotsRequestSchema,
          response: {
            200: ReconciliationResultSchema,
            400: ProblemDetailsSchema,
            422: ProblemDetailsSchema,
          },
        },
      },
      async (request) => {
        return reconcileSnapshots(request.body);
      },
    );
  });

  return app;
}
