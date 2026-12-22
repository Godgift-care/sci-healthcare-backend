import { deploymentsDetected } from './metrics.js';

/**
 * Operational events: things an operator needs to know about the service
 * itself, as opposed to the care-voucher state the read API serves.
 *
 * They are deliberately separate from `event-bus.ts`. That bus carries
 * voucher signals to `GET /stream`, and a deployment is not a care event: it
 * must never appear in a patient-facing feed. This one is in-process too, so
 * a listener in the same process (a test, an operator console) sees a
 * deployment the moment the indexer records it, and the structured log line
 * is the durable record.
 */

/** A contract deployment the indexer had not seen before (#407). */
export type DeploymentDetectedEvent = {
  type: 'deployment_detected';
  /** The new contract id, which is what a dashboard or alert needs. */
  contractId: string;
  /** `registry`, `voucher`, `receipt` or `other`, a bounded label. */
  contract: string;
  fromLedger: number;
  detectedAt: string;
};

export type OperationalEvent = DeploymentDetectedEvent;

type Listener = (event: OperationalEvent) => void;

const listeners = new Set<Listener>();

/** Registers a listener and returns an idempotent unsubscribe. */
export function subscribeOperationalEvents(listener: Listener): () => void {
  listeners.add(listener);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    listeners.delete(listener);
  };
}

/** Fans an event out, returning how many listeners received it. */
export function publishOperationalEvent(event: OperationalEvent): number {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // One listener's failure must not stop the others or fail the indexer:
      // the event has already been counted and logged, which is the contract.
    }
  }
  return listeners.size;
}

/**
 * Records one newly detected deployment: the metric, the event, and the
 * timestamp that makes both comparable.
 *
 * Called only after the `Deployment` row has been written, so the metric
 * cannot count a deployment the read model failed to store.
 */
export function recordDeploymentDetected(
  input: { contractId: string; contract: string; fromLedger: number },
  now: number = Date.now(),
): DeploymentDetectedEvent {
  deploymentsDetected.inc({ contract: input.contract });
  const event: DeploymentDetectedEvent = {
    type: 'deployment_detected',
    contractId: input.contractId,
    contract: input.contract,
    fromLedger: input.fromLedger,
    detectedAt: new Date(now).toISOString(),
  };
  publishOperationalEvent(event);
  return event;
}
