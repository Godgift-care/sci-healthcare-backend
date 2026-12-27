/**
 * Provider onboarding status (#454).
 *
 * Onboarding has two independent halves, both already in the read model: the
 * registry's verification of the clinic (`Provider.status` moving from
 * `Pending` to `Active`) and the off-chain and catalogue documents a clinic
 * must publish before it can accept care vouchers. Nothing here is written to
 * the database: this module derives the status a clinic can act on from the
 * same rows `GET /providers/:address` reads, so there is no second source of
 * truth to keep in sync.
 *
 * Missing documents and next steps are deterministic functions of those rows:
 * the document order is fixed, and a ready clinic has no next steps.
 */

import {
  providerMetadataErrorOf,
  providerMetadataOf,
  providerMetadataStatusOf,
} from './provider-metadata.js';

export const VERIFICATION_STATUSES = [
  'pending',
  'verified',
  'suspended',
  'retired',
  'unknown',
] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const REQUIRED_PROVIDER_DOCUMENTS = ['metadata', 'services'] as const;
export type RequiredProviderDocument = (typeof REQUIRED_PROVIDER_DOCUMENTS)[number];

export const ONBOARDING_DOCUMENT_STATUSES = ['received', 'missing', 'failed'] as const;
export type OnboardingDocumentStatus = (typeof ONBOARDING_DOCUMENT_STATUSES)[number];

export type ProviderOnboardingDocument = {
  key: RequiredProviderDocument;
  label: string;
  status: OnboardingDocumentStatus;
  reason: string | null;
};

export type ProviderOnboarding = {
  address: string;
  name: string;
  status: string;
  verificationStatus: VerificationStatus;
  verified: boolean;
  ready: boolean;
  documents: ProviderOnboardingDocument[];
  missingDocuments: RequiredProviderDocument[];
  nextSteps: string[];
};

export type OnboardingProviderRow = {
  address: string;
  name: string;
  status: string;
  metadataUri: string | null;
  metadata: string | null;
  metadataStatus: string | null;
  metadataError: string | null;
  services: readonly { active: boolean }[];
};

/** Maps the registry status to how far verification has progressed. */
export function verificationStatusOf(status: string): VerificationStatus {
  switch (status) {
    case 'Active':
      return 'verified';
    case 'Pending':
      return 'pending';
    case 'Suspended':
      return 'suspended';
    case 'Retired':
      return 'retired';
    default:
      return 'unknown';
  }
}

function metadataDocumentOf(row: OnboardingProviderRow): ProviderOnboardingDocument {
  const key = 'metadata';
  const label = 'Clinic profile document';
  const fetchStatus = providerMetadataStatusOf(row);

  if (fetchStatus === 'ok') {
    return providerMetadataOf(row) !== null
      ? { key, label, status: 'received', reason: null }
      : { key, label, status: 'failed', reason: 'invalid_document' };
  }
  if (fetchStatus === 'failed') {
    return { key, label, status: 'failed', reason: providerMetadataErrorOf(row) };
  }
  return {
    key,
    label,
    status: 'missing',
    reason: fetchStatus === 'pending' ? 'metadata_fetch_pending' : 'metadata_uri_missing',
  };
}

function servicesDocumentOf(row: OnboardingProviderRow): ProviderOnboardingDocument {
  return row.services.some((s) => s.active)
    ? { key: 'services', label: 'Service catalogue', status: 'received', reason: null }
    : {
        key: 'services',
        label: 'Service catalogue',
        status: 'missing',
        reason: 'no_active_services',
      };
}

function nextStepsFor(
  documents: readonly ProviderOnboardingDocument[],
  verification: VerificationStatus,
): string[] {
  const steps: string[] = [];
  for (const doc of documents) {
    if (doc.status === 'received') continue;
    if (doc.key === 'metadata') {
      if (doc.status === 'failed') {
        steps.push(
          `Fix the clinic profile document (${doc.reason ?? 'unknown'}) and publish a valid document at the metadata URI.`,
        );
      } else if (doc.reason === 'metadata_fetch_pending') {
        steps.push('Wait for the indexer to fetch and validate the clinic profile document.');
      } else {
        steps.push(
          'Publish a clinic profile document (name, address, hours, phone or location) and announce its URI on chain.',
        );
      }
    } else {
      steps.push('Publish at least one active service with a price in the registry.');
    }
  }

  switch (verification) {
    case 'pending':
      steps.push(
        'Wait for the registry administrator to verify the clinic (status must become Active).',
      );
      break;
    case 'suspended':
      steps.push(
        'Contact the registry administrator to lift the suspension before accepting vouchers.',
      );
      break;
    case 'retired':
      steps.push('Register a new provider; a retired clinic cannot be reactivated.');
      break;
    case 'unknown':
      steps.push("Confirm the clinic's status on chain with the registry administrator.");
      break;
    case 'verified':
      break;
  }
  return steps;
}

/** Derives the onboarding status, missing documents and next steps for one clinic. */
export function providerOnboarding(row: OnboardingProviderRow): ProviderOnboarding {
  const documents = [metadataDocumentOf(row), servicesDocumentOf(row)];
  const missingDocuments = documents
    .filter((doc) => doc.status !== 'received')
    .map((doc) => doc.key);
  const verificationStatus = verificationStatusOf(row.status);
  const verified = verificationStatus === 'verified';

  return {
    address: row.address,
    name: row.name,
    status: row.status,
    verificationStatus,
    verified,
    ready: verified && missingDocuments.length === 0,
    documents,
    missingDocuments,
    nextSteps: nextStepsFor(documents, verificationStatus),
  };
}
