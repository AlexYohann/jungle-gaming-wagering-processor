import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { z } from 'zod';
import { ProcessWagerTransaction } from '../../application/ProcessWagerTransaction';
import { Queries } from '../../application/Queries';
import { FAILURE_CODE_POLICY, FailureCode } from '../../domain/wagering/FailureCode';
import type { ProviderIdentityPort } from '../../infrastructure/auth/auth';
import { PROVIDER_IDENTITY } from '../../infrastructure/tokens';
import {
  IdempotencyKeySchema,
  parseWith,
  toWagerCommand,
  WagerTransactionDataSchema,
  UuidSchema,
} from '../contracts/wagerTransactionContract';
import { correlationIdOf, header, type HttpRequest, type HttpResponse } from './httpTypes';
import { type ErrorBody, outcomeStatus, presentOutcome, presentTransaction } from './presenters';

const TransactionIdSchema = UuidSchema;
const ProviderParamsSchema = z.object({ providerId: z.string().min(1).max(255), externalTransactionId: z.string().min(1).max(255) });

function failure(code: FailureCode, message: string, transactionId?: string): ErrorBody {
  return {
    error: { code, message, retryable: FAILURE_CODE_POLICY[code].retryable },
    ...(transactionId === undefined ? {} : { transactionId }),
  };
}

@Controller()
export class WageringController {
  constructor(
    @Inject(ProcessWagerTransaction) private readonly processWagerTransaction: ProcessWagerTransaction,
    @Inject(Queries) private readonly queries: Queries,
    @Inject(PROVIDER_IDENTITY) private readonly providerIdentity: ProviderIdentityPort,
  ) {}

  /** Submit a wager operation. `Idempotency-Key` is mandatory and is the source of truth. */
  @Post('wagering/transactions')
  async submit(
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<Record<string, unknown> | ErrorBody> {
    const correlationId = correlationIdOf(request, response);
    const rawKey = header(request, 'idempotency-key');
    if (rawKey === undefined) {
      response.status(400);
      return failure(FailureCode.InvalidPayload, 'Idempotency-Key header is required');
    }
    const idempotencyKey = parseWith(IdempotencyKeySchema, rawKey);
    const data = parseWith(WagerTransactionDataSchema, body);
    this.providerIdentity.assertMayActAs(data.providerId);

    const result = await this.processWagerTransaction.execute(toWagerCommand(data, idempotencyKey), {
      source: 'http',
      correlationId,
    });
    switch (result.type) {
      case 'outcome':
        response.status(outcomeStatus(result.transaction, result.idempotentReplay));
        return presentOutcome(result.transaction, result.idempotentReplay);
      case 'wallet_not_found':
        response.status(404);
        return failure(FailureCode.WalletNotFound, `Wallet ${data.walletId} does not exist`);
      case 'idempotency_conflict':
        response.status(409);
        return failure(
          FailureCode.IdempotencyConflict,
          result.reason === 'PAYLOAD_MISMATCH'
            ? 'Idempotency-Key already used with a different payload'
            : 'externalTransactionId already used by this provider with another Idempotency-Key',
          result.existingTransactionId,
        );
    }
  }

  @Get('wagering/transactions/:transactionId')
  async get(@Param('transactionId') transactionId: string): Promise<Record<string, unknown>> {
    return presentTransaction(await this.queries.transaction(parseWith(TransactionIdSchema, transactionId)));
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async getByProvider(@Param() params: unknown): Promise<Record<string, unknown>> {
    const { providerId, externalTransactionId } = parseWith(ProviderParamsSchema, params);
    return presentTransaction(await this.queries.transactionByProviderId(providerId, externalTransactionId));
  }
}
