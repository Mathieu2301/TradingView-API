import { systemClock, type Clock } from '../core/clock.js';
import { InvalidArgumentError, NetworkError, NotSupportedError, OrderRefusedError, ProviderError } from '../core/errors.js';
import { instrument as toInstrument, type InstrumentLike } from '../core/instrument.js';
import type { Instrument } from '../core/types.js';
import type { Fill, FillQuery } from '../history/fill.js';
import { normalizeRequest } from '../trade/common.js';
import type { Account, Broker, BrokerQuote, NormalizedOrder, Order, OrderQuery, OrderRequest, Position } from '../trade/types.js';
import { ownerChanges, solanaFills, swapLegs, walletAddress, type OwnerChanges } from './history.js';
import { JupiterClient, mintsOf, type JupiterOptions } from './jupiter.js';
import { SolanaSigner } from './keys.js';
import { SolanaRpc, type SolanaRpcOptions } from './rpc.js';
import { planSwap, type SwapContext, type SwapPlan } from './swap.js';
import { fromRaw, toRaw, TokenBook } from './tokens.js';
import { solanaBalances } from './wallet.js';

/** Defaults when an order reaches the broker without the guard's caps. */
const DEFAULT_CAPS = { slippageBps: 50, maxPriorityFeeLamports: 100_000, maxPriceImpactBps: 100 };
/** A prepared transaction's blockhash expires after about a minute: the order is then expired unless it landed. */
const PREPARED_TTL_MS = 90_000;
const CONFIRM_POLL_MS = 2_000;
const CONFIRM_TIMEOUT_MS = 120_000;

export interface SolanaBrokerOptions extends SolanaRpcOptions {
  /** The wallet's public address (default `$SOLANA_WALLET_ADDRESS`). `solana-live` uses its key's address. */
  address?: string;
  /** Your names for tokens outside the built-in list: `{ SYMBOL: mint }`. */
  tokens?: Record<string, string>;
  /** Jupiter access (default: keyless, or `$JUPITER_API_KEY`). */
  jupiter?: Omit<JupiterOptions, 'tokens' | 'fetch' | 'clock'>;
}

export interface SolanaLiveBrokerOptions extends Omit<SolanaBrokerOptions, 'address'> {
  /** The hot wallet's key. Default: read from `$SOLANA_HOT_WALLET_KEY`. Never put it in a file in your project. */
  signer?: SolanaSigner;
  /** Environment variable holding the key (default `SOLANA_HOT_WALLET_KEY`). */
  keyEnv?: string;
}

const sleepMs = (clock: Clock, ms: number) => clock.sleep(ms);

/**
 * Swaps on Solana through Jupiter, for the trader's own wallet to sign (`solana`): `placeOrder` builds the
 * transaction, checks it (programs, signer, slippage, priority fee, route price) and simulates it, then returns it
 * unsigned in `order.transaction`. Nothing moves until the trader signs it in their wallet (MetaMask, Phantom…)
 * within about a minute. Market orders only: buy with `notional` (quote spent), sell with `size` (base sold).
 */
export class SolanaBroker implements Broker {
  readonly id: string = 'solana';
  readonly environment: Broker['environment'] = 'unsigned';
  readonly network = 'solana' as const;
  readonly host: string;
  readonly address: string;
  readonly rpc: SolanaRpc;
  readonly jupiter: JupiterClient;
  readonly tokens: TokenBook;
  protected readonly clock: Clock;
  protected readonly orders = new Map<string, Order>();
  private readonly customTokens: Record<string, string> | undefined;

  constructor(options: SolanaBrokerOptions = {}, address?: string) {
    this.address = address ?? walletAddress(options.address);
    this.clock = options.clock ?? systemClock;
    this.rpc = new SolanaRpc(options);
    this.jupiter = new JupiterClient({ ...options.jupiter, ...(options.fetch ? { fetch: options.fetch } : {}), clock: this.clock });
    this.tokens = new TokenBook(options.tokens);
    this.customTokens = options.tokens;
    this.host = this.jupiter.host;
  }

  protected context(): SwapContext {
    return { rpc: this.rpc, jupiter: this.jupiter, book: this.tokens, provider: this.id };
  }

  normalize(request: OrderRequest): NormalizedOrder {
    const inst = toInstrument(request.instrument, { assetClass: 'crypto' });
    const order = normalizeRequest({ ...request, instrument: inst }, () => 'ioc');
    if (order.type !== 'market') throw new NotSupportedError(`${this.id}: market swaps only (no ${order.type} orders on chain)`, { provider: this.id });
    if (order.side === 'buy' && order.notional === undefined) throw new InvalidArgumentError(`${this.id}: a buy spends a fixed amount of ${inst.quote}: give notional, not size`);
    if (order.side === 'sell' && order.size === undefined) throw new InvalidArgumentError(`${this.id}: a sell spends a fixed amount of ${inst.base}: give size, not notional`);
    const swap = this.swapMints(inst, order.side);
    if (swap.inputMint === swap.outputMint) throw new InvalidArgumentError(`${this.id}: ${inst.symbol} swaps a token for itself`);
    return { ...order, instrument: inst, swap: { ...swap, ...(request.slippageBps !== undefined ? { slippageBps: request.slippageBps } : {}) } };
  }

  /** What a buy or sell of this pair spends and receives. */
  protected swapMints(inst: Instrument, side: 'buy' | 'sell'): { inputMint: string; outputMint: string } {
    const [base, quote] = mintsOf(inst, this.tokens);
    return side === 'buy' ? { inputMint: quote, outputMint: base } : { inputMint: base, outputMint: quote };
  }

  /** Build, check and simulate the swap of an order (signed by `solana-live`). */
  protected async plan(order: NormalizedOrder, signer?: SolanaSigner): Promise<SwapPlan> {
    const swap = order.swap ?? this.normalize(order).swap!;
    const cluster = await this.rpc.cluster();
    if (cluster !== 'mainnet-beta') throw new OrderRefusedError(`${this.id}: swaps run on Solana mainnet (Jupiter routes there only); the RPC endpoint serves ${cluster ?? 'an unknown network'}`, { provider: this.id, reason: 'transaction' });
    const decimals = (await this.tokens.mintInfo(swap.inputMint, this.rpc)).decimals;
    const amount = toRaw(order.side === 'buy' ? order.notional! : order.size!, decimals);
    if (amount <= 0n) throw new InvalidArgumentError(`${this.id}: the order amount rounds to zero`);
    return planSwap(
      { ...this.context(), ...(signer ? { signer } : {}) },
      {
        owner: this.address,
        inputMint: swap.inputMint,
        outputMint: swap.outputMint,
        amount,
        slippageBps: swap.slippageBps ?? DEFAULT_CAPS.slippageBps,
        maxPriorityFeeLamports: swap.maxPriorityFeeLamports ?? DEFAULT_CAPS.maxPriorityFeeLamports,
        maxPriceImpactBps: swap.maxPriceImpactBps ?? DEFAULT_CAPS.maxPriceImpactBps,
        clientOrderId: order.clientOrderId,
      },
    );
  }

  protected baseOrder(order: NormalizedOrder): Order {
    const now = this.clock.now();
    return {
      broker: this.id,
      id: order.clientOrderId,
      clientOrderId: order.clientOrderId,
      instrument: order.instrument,
      side: order.side,
      type: 'market',
      status: 'pending',
      timeInForce: 'ioc',
      ...(order.size !== undefined ? { size: order.size } : {}),
      ...(order.notional !== undefined ? { notional: order.notional } : {}),
      filledSize: 0,
      createdAt: now,
    };
  }

  /** Builds the swap and returns it unsigned in `order.transaction`, status `pending` until the trader signs. */
  async placeOrder(order: NormalizedOrder): Promise<Order> {
    const known = this.orders.get(order.clientOrderId);
    if (known) return known;
    const plan = await this.plan(order);
    const placed: Order = {
      ...this.baseOrder(order),
      transaction: {
        network: 'solana',
        unsigned: plan.wire,
        lastValidBlockHeight: plan.lastValidBlockHeight,
        inAmount: plan.build.inAmount,
        expectedOut: plan.build.outAmount,
        minOut: plan.build.otherAmountThreshold,
        priorityFeeLamports: Number(plan.priorityFeeLamports),
        unitsConsumed: plan.unitsConsumed,
      },
    };
    this.orders.set(order.clientOrderId, placed);
    return placed;
  }

  /** Build, check and simulate without keeping anything (the guard's dry run). */
  async testOrder(order: NormalizedOrder): Promise<void> {
    await this.plan(order);
  }

  /** The fill of a landed swap, oriented on the order's pair. */
  protected orderFill(changes: OwnerChanges, order: Pick<Order, 'instrument' | 'side'>, swap: { inputMint: string; outputMint: string }): Fill | undefined {
    const legs = swapLegs(changes);
    if (!legs || legs.spent.mint !== swap.inputMint || legs.received.mint !== swap.outputMint) return undefined;
    const [base, quote] = order.side === 'buy' ? [legs.received, legs.spent] : [legs.spent, legs.received];
    const size = fromRaw(base.raw, base.decimals);
    const quoteAmount = fromRaw(quote.raw, quote.decimals);
    return {
      provider: this.id,
      instrument: order.instrument,
      time: changes.time,
      side: order.side,
      price: size > 0 ? quoteAmount / size : 0,
      size,
      fee: fromRaw(changes.feeLamports + legs.extraLamports, 9),
      feeAsset: 'SOL',
      id: changes.signature,
      orderId: changes.signature,
      liquidity: 'taker',
    };
  }

  /** An order filled by a landed transaction, from its parsed transaction. */
  protected async landed(base: Order, signature: string): Promise<Order | undefined> {
    const tx = await this.rpc.transaction(signature);
    if (!tx) return undefined;
    const changes = ownerChanges(tx, this.address);
    const fill = changes && this.orderFill(changes, base, this.swapMints(base.instrument, base.side));
    const { transaction: _t, ...rest } = base;
    if (!fill) return { ...rest, id: signature, status: 'rejected', updatedAt: this.clock.now() };
    return { ...rest, id: signature, status: 'filled', filledSize: fill.size, avgFillPrice: fill.price, fills: [fill], updatedAt: fill.time };
  }

  /** Did a transaction with this order's memo land? (`getSignaturesForAddress` reports memos.) */
  protected async findByMemo(clientOrderId: string): Promise<string | undefined> {
    const rows = await this.rpc.signatures(this.address, { limit: 100 });
    return rows.find((r) => r.err === null && (r.memo ?? '').includes(`tickwire:${clientOrderId}`))?.signature;
  }

  /** A prepared order: filled once its transaction lands, expired once its blockhash is too old. */
  protected async refresh(order: Order): Promise<Order> {
    if (order.status !== 'pending') return order;
    const signature = await this.findByMemo(order.clientOrderId);
    const done = signature ? await this.landed(order, signature) : undefined;
    const next = done ?? (this.clock.now() - order.createdAt > PREPARED_TTL_MS ? { ...order, status: 'expired' as const, updatedAt: this.clock.now() } : order);
    this.orders.set(order.clientOrderId, next);
    return next;
  }

  async getOrder(ref: { id?: string; clientOrderId?: string; instrument?: InstrumentLike }): Promise<Order | undefined> {
    const known = ref.clientOrderId ? this.orders.get(ref.clientOrderId) : [...this.orders.values()].find((o) => o.id === ref.id);
    if (known) return this.refresh(known);
    if (!ref.clientOrderId || !ref.instrument) return undefined;
    // Not built by this process: look for a landed swap carrying the id.
    const signature = await this.findByMemo(ref.clientOrderId);
    if (!signature) return undefined;
    const inst = toInstrument(ref.instrument, { assetClass: 'crypto' });
    const tx = await this.rpc.transaction(signature);
    const changes = tx ? ownerChanges(tx, this.address) : undefined;
    const [base] = mintsOf(inst, this.tokens);
    const legs = changes && swapLegs(changes);
    if (!legs) return undefined;
    const side = legs.received.mint === base ? 'buy' : 'sell';
    const order: Order = { broker: this.id, id: signature, clientOrderId: ref.clientOrderId, instrument: inst, side, type: 'market', status: 'pending', filledSize: 0, createdAt: changes.time };
    return this.landed(order, signature);
  }

  async listOrders(query: OrderQuery = {}): Promise<Order[]> {
    const status = query.status ?? 'open';
    const all = await Promise.all([...this.orders.values()].map((o) => this.refresh(o)));
    return all.filter((o) => status === 'all' || (status === 'open') === (o.status === 'pending'));
  }

  /** Forgets a prepared transaction (it can still land if the trader already signed it). */
  async cancelOrder(ref: { id?: string; clientOrderId?: string }): Promise<Order | undefined> {
    const order = await this.getOrder(ref);
    if (!order || order.status !== 'pending') return order;
    const canceled: Order = { ...order, status: 'canceled', updatedAt: this.clock.now() };
    this.orders.set(order.clientOrderId, canceled);
    return canceled;
  }

  async cancelAll(): Promise<number> {
    const open = await this.listOrders({ status: 'open' });
    for (const o of open) await this.cancelOrder({ clientOrderId: o.clientOrderId });
    return open.length;
  }

  /** One position per token held, priced in USD, as `SYMBOL/USDC`. */
  async getPositions(): Promise<Position[]> {
    const wallet = await solanaBalances({ address: this.address, rpc: this.rpc, jupiter: this.jupiter, book: this.tokens });
    return wallet.tokens
      .filter((t) => t.amount > 0 && t.symbol !== 'USDC')
      .map((t) => ({
        broker: this.id,
        instrument: toInstrument(`${t.symbol}/USDC`, { assetClass: 'crypto', native: `${t.mint}/${this.tokens.mint('USDC')}` }),
        size: t.amount,
        ...(t.usdValue !== undefined ? { marketValue: t.usdValue } : {}),
      }));
  }

  /** The wallet in USD: every token Jupiter prices; cash is the stablecoins. */
  async getAccount(): Promise<Account> {
    const wallet = await solanaBalances({ address: this.address, rpc: this.rpc, jupiter: this.jupiter, book: this.tokens });
    return {
      broker: this.id,
      paper: false,
      currency: 'USD',
      equity: wallet.usdValue,
      cash: wallet.cash,
      balances: wallet.tokens.map((t) => ({ asset: t.symbol, free: t.amount, locked: 0 })),
      ...(wallet.unpriced.length ? { unpriced: wallet.unpriced } : {}),
    };
  }

  /** Jupiter's reference price of the base in the quote (bid = ask). */
  async quote(input: InstrumentLike): Promise<BrokerQuote> {
    const inst: Instrument = toInstrument(input, { assetClass: 'crypto' });
    const [base, quote] = mintsOf(inst, this.tokens);
    const prices = await this.jupiter.prices([base, quote]);
    const b = prices.get(base);
    const q = prices.get(quote);
    if (b === undefined || q === undefined) throw new ProviderError(`${this.id}: no reference price for ${inst.symbol}`, { provider: this.id });
    return { bid: b / q, ask: b / q };
  }

  /** The wallet's swaps, from public chain data. */
  async fills(query: FillQuery & { instruments?: InstrumentLike[] } = {}): Promise<Fill[]> {
    return solanaFills({ ...query, address: this.address, rpc: this.rpc, ...(this.customTokens ? { tokens: this.customTokens } : {}) });
  }
}

/**
 * Real-money swaps from a dedicated hot wallet whose key sits in an environment variable (`solana-live`): the
 * transaction is built, checked and simulated with its signature like on `solana`, then sent and confirmed.
 * Use a wallet holding small funds, never your main wallet. Only through `guard()` with `live: true`,
 * `dailyLossLimit`, `maxOrderSize` and `allowedMints`.
 */
export class SolanaLiveBroker extends SolanaBroker {
  override readonly id: string = 'solana-live';
  override readonly environment: Broker['environment'] = 'live';
  readonly #signer: SolanaSigner;

  constructor(options: SolanaLiveBrokerOptions = {}) {
    const signer = options.signer ?? SolanaSigner.fromEnv(options.keyEnv);
    super(options, signer.publicKey);
    this.#signer = signer;
  }

  override async testOrder(order: NormalizedOrder): Promise<void> {
    await this.plan(order, this.#signer);
  }

  /** Signs, simulates with the signature, sends, then waits for the chain to confirm (resending the same bytes). */
  override async placeOrder(order: NormalizedOrder): Promise<Order> {
    const known = this.orders.get(order.clientOrderId);
    if (known) return this.refresh(known);
    const plan = await this.plan(order, this.#signer);
    const pending: Order = { ...this.baseOrder(order), id: plan.signature! };
    this.orders.set(order.clientOrderId, pending);
    const result = await this.confirm(pending, plan);
    this.orders.set(order.clientOrderId, result);
    return result;
  }

  private async sendOnce(wire: string): Promise<void> {
    try {
      await this.rpc.send(wire);
    } catch (error) {
      // A lost answer is fine (same bytes, same signature, executed at most once); a refused preflight is not.
      if (error instanceof NetworkError || (error instanceof ProviderError && (error.status ?? 0) >= 500)) return;
      if (error instanceof ProviderError) throw new OrderRefusedError(`${this.id}: the RPC refused the transaction: ${error.message}`, { provider: this.id, reason: 'transaction' });
      throw error;
    }
  }

  private async confirm(order: Order, plan: SwapPlan): Promise<Order> {
    const signature = plan.signature!;
    const start = this.clock.now();
    await this.sendOnce(plan.wire);
    for (;;) {
      await sleepMs(this.clock, CONFIRM_POLL_MS);
      const [status] = await this.rpc.signatureStatuses([signature]).catch(() => [null]);
      if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
        if (status.err) return { ...order, status: 'rejected', updatedAt: this.clock.now() };
        for (let i = 0; i < 5; i++) {
          const done = await this.landed(order, signature);
          if (done) return done;
          await sleepMs(this.clock, CONFIRM_POLL_MS);
        }
        return order;
      }
      const height = await this.rpc.blockHeight().catch(() => 0);
      if (height > plan.lastValidBlockHeight) {
        const [last] = await this.rpc.signatureStatuses([signature]).catch(() => [null]);
        if (!last) return { ...order, status: 'expired', updatedAt: this.clock.now() };
      }
      // Unknown after the timeout: still pending; getOrder({ clientOrderId }) tells later.
      if (this.clock.now() - start > CONFIRM_TIMEOUT_MS) return order;
      if (!status) await this.sendOnce(plan.wire);
    }
  }

  /** The hot wallet's public address (the key itself is never exposed). */
  get publicKey(): string {
    return this.#signer.publicKey;
  }
}
