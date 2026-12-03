import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { z } from 'zod';
import { CreateWallet } from '../../application/CreateWallet';
import { LEDGER_DEFAULT_LIMIT, LEDGER_MAX_LIMIT, Queries } from '../../application/Queries';
import { ReconcileWallet } from '../../application/ReconcileWallet';
import { Money } from '../../domain/money/Money';
import { MoneySchema, parseWith, UuidSchema } from '../contracts/wagerTransactionContract';
import { correlationIdOf, type HttpRequest, type HttpResponse } from './httpTypes';
import { presentLedgerPage, presentReconciliation, presentWallet } from './presenters';

const CreateWalletSchema = z.object({ playerId: UuidSchema, initialBalance: MoneySchema });
const WalletIdSchema = UuidSchema;
const LedgerQuerySchema = z.object({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(LEDGER_MAX_LIMIT).default(LEDGER_DEFAULT_LIMIT),
});

@Controller('wallets')
export class WalletsController {
  constructor(
    @Inject(CreateWallet) private readonly createWallet: CreateWallet,
    @Inject(ReconcileWallet) private readonly reconcileWallet: ReconcileWallet,
    @Inject(Queries) private readonly queries: Queries,
  ) {}

  @Post()
  @HttpCode(201)
  async create(
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<Record<string, unknown>> {
    const correlationId = correlationIdOf(request, response);
    const input = parseWith(CreateWalletSchema, body);
    const wallet = await this.createWallet.execute(
      { playerId: input.playerId, initialBalance: Money.from(input.initialBalance) },
      correlationId,
    );
    return presentWallet(wallet);
  }

  @Get(':walletId')
  async get(@Param('walletId') walletId: string): Promise<Record<string, unknown>> {
    return presentWallet(await this.queries.wallet(parseWith(WalletIdSchema, walletId)));
  }

  @Get(':walletId/ledger')
  async ledger(@Param('walletId') walletId: string, @Query() query: unknown): Promise<Record<string, unknown>> {
    const { cursor, limit } = parseWith(LedgerQuerySchema, query);
    return presentLedgerPage(await this.queries.ledger(parseWith(WalletIdSchema, walletId), cursor, limit));
  }

  @Post(':walletId/reconciliation')
  @HttpCode(200)
  async reconcile(
    @Param('walletId') walletId: string,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<Record<string, unknown>> {
    const correlationId = correlationIdOf(request, response);
    return presentReconciliation(await this.reconcileWallet.execute(parseWith(WalletIdSchema, walletId), correlationId));
  }
}
