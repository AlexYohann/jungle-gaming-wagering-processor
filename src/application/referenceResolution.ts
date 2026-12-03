import type { WagerTransaction } from '../domain/wagering/WagerTransaction';
import type { Repositories } from './ports/repositories';

export interface ResolvedReference {
  reference: WagerTransaction | undefined;
  referenceAlreadyReversed: boolean;
}

/**
 * Resolves the reference of `transaction` by (providerId, referenceExternalTransactionId) and
 * whether it was already reversed. Called with the wallet lock held, so a reference in the same
 * wallet cannot change status (or gain a reversal) until this transaction commits.
 */
export async function resolveReference(repos: Repositories, transaction: WagerTransaction): Promise<ResolvedReference> {
  const externalId = transaction.referenceExternalTransactionId;
  if (externalId === undefined) {
    return { reference: undefined, referenceAlreadyReversed: false };
  }
  const reference = (await repos.transactions.findByProviderTransactionId(transaction.providerId, externalId))?.transaction;
  const referenceAlreadyReversed =
    reference !== undefined && transaction.isReversal() ? await repos.transactions.hasProcessedReversalOf(reference.id) : false;
  return { reference, referenceAlreadyReversed };
}
