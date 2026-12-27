import { prisma } from '../db.js';

/** Every contract deployment with its ledger range, oldest first per type. */
export function listDeployments() {
  return prisma.deployment.findMany({
    select: { type: true, contractId: true, fromLedger: true, toLedger: true },
    orderBy: [{ type: 'asc' }, { fromLedger: 'asc' }],
  });
}

/** Every admin proposal and acceptance, in the order the chain saw them. */
export function listGovernanceEvents() {
  return prisma.governanceEvent.findMany({
    orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
  });
}
