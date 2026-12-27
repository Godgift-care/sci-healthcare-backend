"use strict";
/**
 * Typed models representing the SCI Healthcare API schemas and read model.
 * These types match the backend's OpenAPI contract and serve as the single source
 * of truth for consumers (including the frontend and external tools).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.API_ERROR_CODES = void 0;
exports.isApiErrorCode = isApiErrorCode;
/**
 * The `error` codes the API documents (#296), read off
 * `components.schemas.ErrorEnvelope` and the examples beside it in
 * `openapi.json`.
 *
 * This is the set a client can switch on today, not a validation: the API
 * answers any code it likes, so a code added later arrives as a string that
 * is simply not in this list. `src/__tests__/openapi-docs.test.ts` fails if
 * the spec ever documents a code that is missing here, which is what keeps
 * the two in step.
 */
exports.API_ERROR_CODES = [
    // Validation of the request itself.
    'bad_request',
    'payload_too_large',
    'payload_too_deep',
    'invalid_query',
    'invalid_cursor',
    'invalid_code',
    'invalid_limit',
    'unknown_fields',
    'filter_required',
    // A lookup that found nothing, or an id the read model does not have.
    'provider_not_found',
    'service_not_found',
    'voucher_not_found',
    'dispute_not_found',
    'failure_not_found',
    'unauthorized',
    'receipt_not_found',
    'attester_not_found',
    'sponsor_not_found',
    'route_not_found',
    'webhook_delivery_not_found',
    'webhook_delivery_not_failed',
    'method_not_allowed',
    // Refusals that are about the server rather than the request.
    'rate_limited',
    'database_unavailable',
    'maintenance_mode',
    'internal_error',
    'stream_full',
    // Signed admin endpoint refusals (#475).
    'admin_disabled',
    'admin_signature_required',
    'admin_signature_invalid',
    'indexer_not_initialized',
];
/** Whether an `ApiError.error` is one of the codes the API documents. */
function isApiErrorCode(code) {
    return exports.API_ERROR_CODES.includes(code);
}
//# sourceMappingURL=types.js.map