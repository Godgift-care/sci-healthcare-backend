import { createHash } from 'node:crypto';

import { env, WEBHOOK_SECRETS } from '../env.js';
import { AUDIT_ACTIONS, recordStateChange, resolveAuditActor } from './audit.js';

/**
 * Records operational configuration state at process startup (#385).
 *
 * Maintenance mode is enabled through the environment and secret rotation is
 * a configuration change, so neither has a command that could write the log
 * itself. Comparing against the last recorded state means a normal restart
 * writes nothing while an actual change leaves one timestamped entry.
 */
export async function recordStartupOpsState(): Promise<void> {
  const maintenanceEnabled =
    process.env.MAINTENANCE_MODE === 'true' || env.MAINTENANCE_MODE === 'true';
  await recordStateChange(
    maintenanceEnabled ? AUDIT_ACTIONS.MAINTENANCE_ENABLED : AUDIT_ACTIONS.MAINTENANCE_DISABLED,
    'maintenance',
    { enabled: maintenanceEnabled },
  );

  // Fingerprint the configured webhook signing keys without storing any key
  // material. A changed fingerprint means a key was added, removed or rotated.
  const fingerprint =
    WEBHOOK_SECRETS.length === 0
      ? 'none'
      : createHash('sha256')
          .update([...WEBHOOK_SECRETS].sort().join('\n'))
          .digest('hex')
          .slice(0, 16);
  await recordStateChange(AUDIT_ACTIONS.SECRETS_ROTATED, 'webhook-secrets', {
    fingerprint,
    keyCount: WEBHOOK_SECRETS.length,
  });
}

/** Best-effort wrapper: an audit write must not stop the service booting. */
export async function auditStartupStateSafely(log?: {
  warn: (obj: object, msg: string) => void;
}): Promise<void> {
  try {
    await recordStartupOpsState();
  } catch (err) {
    log?.warn({ err, actor: resolveAuditActor() }, 'could not record startup audit state');
  }
}
