import type { FastifyInstance } from 'fastify';
import { type GraphQLError, execute, parse, validate } from 'graphql';
import { z } from 'zod';

import { rootValue } from '../graphql/resolvers.js';
import { schema } from '../graphql/schema.js';
import { ApiError } from '../lib/errors.js';

/**
 * Longest query this endpoint runs (#430).
 *
 * A GraphQL document is parsed, validated and then planned, all before a
 * resolver touches the database, so an unbounded query string is CPU an
 * anonymous caller gets for free. The limit is far above any hand-written
 * operation a dashboard needs and still bounds that work.
 */
export const MAX_QUERY_LENGTH = 20_000;

const graphqlBody = z.object({
  query: z.string().min(1).max(MAX_QUERY_LENGTH),
  variables: z.record(z.string(), z.unknown()).optional(),
  operationName: z.string().min(1).max(255).optional(),
});

/**
 * What an execution error may show a client.
 *
 * A resolver that threw a `GraphQLError` with an `extensions.code` said
 * something on purpose — a missing filter, an unparseable date — and that
 * message is the answer. Anything else is a crash or a database failure, and
 * its message belongs in the log line, not in the response, exactly as the
 * REST error handler treats a 5xx.
 */
function publicError(error: GraphQLError) {
  // No `originalError` means no resolver threw: the engine refused the
  // operation itself (for example a mutation on a schema with no Mutation
  // type), and that message is a fact about the request, not an internal fault.
  const intentional =
    typeof error.extensions.code === 'string' || error.originalError === undefined;
  return {
    message: intentional ? error.message : 'Internal server error',
    ...(error.path ? { path: error.path } : {}),
    ...(error.locations ? { locations: error.locations } : {}),
    ...(intentional ? { extensions: error.extensions } : {}),
  };
}

/**
 * The GraphQL endpoint (#430).
 *
 * One POST that answers `{ data, errors }`, the shape every GraphQL client
 * already understands. It mirrors the read routes: the same filters, the
 * same serialisers, the same amount and timestamp formats, and no mutation
 * type at all, because this service is read-only.
 *
 * It is hidden from the OpenAPI document: OpenAPI cannot describe a GraphQL
 * schema usefully, and the schema is served by introspection instead.
 */
export function graphqlRoutes(app: FastifyInstance): void {
  app.post(
    '/graphql',
    {
      schema: {
        hide: true,
        summary: 'GraphQL read API',
        description:
          'Accepts `{ "query": string, "variables"?: object, "operationName"?: string }` ' +
          'and answers `{ data, errors }`. The schema mirrors the REST read routes and ' +
          'is available through introspection.',
      },
    },
    async (req, reply) => {
      const parsed = graphqlBody.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(
          400,
          'invalid_query',
          'Invalid GraphQL request body',
          parsed.error.issues,
        );
      }

      let document;
      try {
        document = parse(parsed.data.query);
      } catch (err) {
        throw new ApiError(400, 'invalid_query', 'GraphQL syntax error', {
          errors: [(err as Error).message],
        });
      }

      const validationErrors = validate(schema, document);
      if (validationErrors.length > 0) {
        throw new ApiError(400, 'invalid_query', 'Invalid GraphQL query', {
          errors: validationErrors.map((error) => error.message),
        });
      }

      const result = await execute({
        schema,
        document,
        rootValue,
        ...(parsed.data.variables ? { variableValues: parsed.data.variables } : {}),
        ...(parsed.data.operationName ? { operationName: parsed.data.operationName } : {}),
        contextValue: { log: req.log },
      });

      const errors = result.errors?.map(publicError);
      if (errors && errors.length > 0) {
        req.log.warn({ errors: result.errors?.map((e) => e.message) }, 'graphql query failed');
      }

      // An answer to a POST is never reusable: two different bodies can share
      // one URL.
      reply.header('cache-control', 'no-store');
      return errors && errors.length > 0 ? { data: result.data, errors } : { data: result.data };
    },
  );
}
