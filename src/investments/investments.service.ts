import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import {
  AssetClass,
  InvestmentHolding,
} from "./entities/investment-holding.entity.js";
import { DataSource, IsNull, Not, Repository } from "typeorm";
import {
  InvestmentTransaction,
  TradeType,
} from "./entities/investment-transaction.entity.js";
import { CreateTradeDTO } from "./dto/create-trade.dto.js";
import { TradeSegment } from "./enums/transaction.enum.js";
import {
  HoldingResponseDTO,
  RecentActivityItemDTO,
  ShareMarketDashboardDTO,
} from "./interfaces/dashboard-metrics.interface.js";
import { PortfolioHoldingsResponseDTO } from "./interfaces/portfolio-holdings.interface.js";
import { Account } from "../accounts/entities/account.entity.js";
import {
  Transaction,
  TransactionType,
} from "../transactions/entities/transaction.entity.js";
import { Category, CategoryType } from "../categories/entities/category.entity.js";

@Injectable()
export class InvestmentsService {
  constructor(
    @InjectRepository(InvestmentHolding)
    private investmentHoldingRepository: Repository<InvestmentHolding>,

    @InjectRepository(InvestmentTransaction)
    private investmentTransactionRepository: Repository<InvestmentTransaction>,

    private dataSource: DataSource,
  ) {}

  async processTrade(dto: CreateTradeDTO): Promise<InvestmentTransaction> {
    const tradeDate = new Date(dto.tradeDate);
    if (Number.isNaN(tradeDate.getTime())) {
      throw new BadRequestException("tradeDate must be a valid ISO date.");
    }

    const tickerSymbol = dto.tickerSymbol.trim().toUpperCase();
    if (!tickerSymbol) {
      throw new BadRequestException("tickerSymbol must not be empty.");
    }

    // Execute within a database transaction to ensure ledger and holding stay in sync
    return this.dataSource.transaction(async (manager) => {
      // 1. Handle MTF Interest Deductions (No holding impact)
      if (dto.tradeType === TradeType.MTF_INTEREST) {
        this.assertNonNegativeNumber(dto.chargesAndTaxes, "chargesAndTaxes");

        const mtfCategoryId = await this.findMtfExpenseCategoryId(
          manager,
          dto.userId,
        );

        await this.applyWalletFlow(
          manager,
          dto,
          Number(dto.chargesAndTaxes),
          false,
          "MTF interest",
          mtfCategoryId,
        );

        const interestTx = manager.create(InvestmentTransaction, {
          userId: dto.userId,
          accountId: dto.accountId ?? null,
          tradeType: TradeType.MTF_INTEREST,
          chargesAndTaxes: dto.chargesAndTaxes,
          tradeDate,
          broker: dto.broker ?? "Groww",
          importFingerprint: dto.importFingerprint ?? null,
        });
        return manager.save(interestTx);
      }

      // Dividends affect the ledger but do not change share quantities.
      if (dto.tradeType === TradeType.DIVIDEND) {
        this.assertNonNegativeNumber(dto.quantity, "quantity");
        this.assertNonNegativeNumber(dto.executionPrice, "executionPrice");
        this.assertNonNegativeNumber(dto.chargesAndTaxes, "chargesAndTaxes");
        await this.applyWalletFlow(
          manager,
          dto,
          Number(dto.executionPrice) * Number(dto.quantity) -
            Number(dto.chargesAndTaxes ?? 0),
          true,
          `Dividend — ${tickerSymbol}`,
        );

        // 2. Find or Initialize the Portfolio Holding
        const holding = await manager.findOne(InvestmentHolding, {
          where: { userId: dto.userId, tickerSymbol },
        });

        return manager.save(
          manager.create(InvestmentTransaction, {
            userId: dto.userId,
            accountId: dto.accountId ?? null,
            holdingId: holding?.id,
            tradeType: TradeType.DIVIDEND,
            quantity: dto.quantity,
            executionPrice: dto.executionPrice,
            chargesAndTaxes: dto.chargesAndTaxes ?? 0,
            tradeDate,
            broker: dto.broker ?? "Groww",
            importFingerprint: dto.importFingerprint ?? null,
          }),
        );
      }

      if (dto.tradeType !== TradeType.BUY && dto.tradeType !== TradeType.SELL) {
        throw new BadRequestException(
          `Unsupported trade type: ${dto.tradeType}`,
        );
      }

      this.assertPositiveNumber(dto.quantity, "quantity");
      this.assertNonNegativeNumber(dto.executionPrice, "executionPrice");
      this.assertNonNegativeNumber(dto.chargesAndTaxes, "chargesAndTaxes");
      if (!dto.segment) {
        throw new BadRequestException(
          "segment is required for BUY and SELL trades.",
        );
      }

      // 2. Find or Initialize the Portfolio Holding
      let holding = await manager.findOne(InvestmentHolding, {
        where: { userId: dto.userId, tickerSymbol },
        lock: { mode: "pessimistic_write" },
      });

      if (!holding && dto.tradeType === TradeType.BUY) {
        holding = manager.create(InvestmentHolding, {
          userId: dto.userId,
          tickerSymbol,
          name: tickerSymbol, // Can be updated via a separate market data API later
          assetClass: AssetClass.EQUITY,
          deliveryQuantity: 0,
          mtfQuantity: 0,
          averagePrice: 0,
        });
      } else if (!holding && dto.tradeType === TradeType.SELL) {
        throw new NotFoundException(
          `Cannot sell ${tickerSymbol} - holding not found.`,
        );
      }

      if (!holding) {
        throw new BadRequestException(
          `Cannot process ${dto.tradeType} for ${tickerSymbol}.`,
        );
      }

      const quantity = dto.quantity as number;
      const executionPrice = dto.executionPrice as number;
      const chargesAndTaxes = dto.chargesAndTaxes ?? 0;
      const cashAmount = quantity * executionPrice + chargesAndTaxes;
      await this.applyWalletFlow(
        manager,
        dto,
        dto.tradeType === TradeType.BUY
          ? cashAmount
          : quantity * executionPrice - chargesAndTaxes,
        dto.tradeType === TradeType.SELL,
        `${dto.tradeType === TradeType.BUY ? "Share purchase" : "Share sale"} — ${tickerSymbol}`,
      );
      const isMtf = dto.segment === TradeSegment.MTF;
      let realizedPnl: number | undefined;

      // 3. Process BUY Order
      if (dto.tradeType === TradeType.BUY) {
        const currentTotalQty =
          Number(holding.deliveryQuantity) + Number(holding.mtfQuantity);
        const currentInvested = currentTotalQty * Number(holding.averagePrice);
        const newInvested = quantity * executionPrice;

        // Calculate new Weighted Average Cost Basis (WACB)
        const newTotalQty = currentTotalQty + quantity;
        holding.averagePrice = (currentInvested + newInvested) / newTotalQty;

        if (isMtf) {
          holding.mtfQuantity = Number(holding.mtfQuantity) + quantity;
        } else {
          holding.deliveryQuantity =
            Number(holding.deliveryQuantity) + quantity;
        }
      }

      // 4. Process SELL Order
      else if (dto.tradeType === TradeType.SELL) {
        const availableQty = isMtf
          ? Number(holding.mtfQuantity)
          : Number(holding.deliveryQuantity);

        if (availableQty < quantity) {
          throw new BadRequestException(
            `Insufficient ${dto.segment} quantity for ${tickerSymbol}. Available: ${availableQty}`,
          );
        }

        if (isMtf) {
          holding.mtfQuantity = Number(holding.mtfQuantity) - quantity;
        } else {
          holding.deliveryQuantity =
            Number(holding.deliveryQuantity) - quantity;
        }

        // Calculate Realized Profit/Loss: (Sell Price - Buy Avg Price) * Qty - Charges
        const grossPnl =
          (executionPrice - Number(holding.averagePrice)) * quantity;
        realizedPnl = grossPnl - chargesAndTaxes;
      }

      // 5. Update Aggregate Holding Values
      const finalTotalQty =
        Number(holding.deliveryQuantity) + Number(holding.mtfQuantity);
      holding.investedAmount = finalTotalQty * Number(holding.averagePrice);

      // Save Holding
      const savedHolding = await manager.save(holding);

      // 6. Record the Transaction Ledger Entry
      const transaction = manager.create(InvestmentTransaction, {
        userId: dto.userId,
        accountId: dto.accountId ?? null,
        holdingId: savedHolding.id,
        tradeType: dto.tradeType,
        segment: dto.segment,
        quantity: dto.quantity,
        executionPrice: dto.executionPrice,
        chargesAndTaxes,
        broker: dto.broker ?? "Groww",
        importFingerprint: dto.importFingerprint ?? null,
        ...(realizedPnl === undefined ? {} : { realizedPnl }),
        tradeDate,
      });

      return manager.save(transaction);
    });
  }

  private async findMtfExpenseCategoryId(
    manager: import("typeorm").EntityManager,
    userId: string,
  ): Promise<string | null> {
    const categories = await manager
      .createQueryBuilder(Category, "c")
      .where("c.type = :type", { type: CategoryType.EXPENSE })
      .andWhere("(c.userId = :userId OR c.userId IS NULL)", { userId })
      .andWhere("LOWER(TRIM(c.name)) = :name", { name: "groww mtf" })
      .orderBy("CASE WHEN c.userId = :userId THEN 0 ELSE 1 END", "ASC")
      .getMany();
    return categories[0]?.id ?? null;
  }

  private async applyWalletFlow(
    manager: import("typeorm").EntityManager,
    dto: CreateTradeDTO,
    amount: number,
    isIncome: boolean,
    note: string,
    categoryId: string | null = null,
  ): Promise<void> {
    if (!dto.accountId) return;
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException("Net wallet amount cannot be negative.");
    }
    if (amount === 0) return;
    const account = await manager.findOne(Account, {
      where: { id: dto.accountId, userId: dto.userId, isArchived: false },
      lock: { mode: "pessimistic_write" },
    });
    if (!account) throw new NotFoundException("Selected wallet was not found.");
    account.balance = Number(account.balance) + (isIncome ? amount : -amount);
    await manager.save(Account, account);
    await manager.save(
      Transaction,
      manager.create(Transaction, {
        userId: dto.userId,
        accountId: account.id,
        categoryId,
        type: isIncome ? TransactionType.INCOME : TransactionType.EXPENSE,
        amount,
        transactionDate: new Date(dto.tradeDate),
        merchant: dto.broker ?? "Groww",
        note,
      }),
    );
  }

  async getMtfInterestTransactions(userId: string) {
    const rows = await this.investmentTransactionRepository.find({
      where: { userId, tradeType: TradeType.MTF_INTEREST },
      relations: ["account"],
      order: { tradeDate: "DESC" },
    });

    return rows.map((tx) => ({
      id: tx.id,
      amount: Number(tx.chargesAndTaxes ?? 0),
      tradeDate: tx.tradeDate,
      broker: tx.broker,
      accountId: tx.accountId,
      account: tx.account
        ? {
            id: tx.account.id,
            name: tx.account.name,
            accountNumberLast4: tx.account.accountNumberLast4 ?? null,
          }
        : null,
    }));
  }

  async getProfitLoss(userId: string) {
    const sellTransactions = await this.investmentTransactionRepository.find({
      where: { userId, tradeType: TradeType.SELL },
      relations: ["holding"],
      order: { tradeDate: "DESC" },
    });

    const trades = sellTransactions.map((tx) => {
      const quantity = Number(tx.quantity ?? 0);
      const sellPrice = Number(tx.executionPrice ?? 0);
      const sellValue = quantity * sellPrice;
      const chargesAndTaxes = Number(tx.chargesAndTaxes ?? 0);
      const netPnl = tx.realizedPnl === null ? null : Number(tx.realizedPnl);
      const grossPnl = netPnl === null ? null : netPnl + chargesAndTaxes;
      const buyCost = grossPnl === null ? null : sellValue - grossPnl;
      const buyAvgPrice =
        buyCost !== null && quantity > 0 ? buyCost / quantity : null;
      const returnPercent =
        buyCost !== null && buyCost > 0 && netPnl !== null
          ? (netPnl / buyCost) * 100
          : null;

      return {
        id: tx.id,
        tradeDate: tx.tradeDate,
        tickerSymbol:
          tx.holding?.tickerSymbol ?? tx.holding?.name ?? "Unknown",
        companyName:
          tx.holding?.name ?? tx.holding?.tickerSymbol ?? "Unknown",
        segment: tx.segment ?? TradeSegment.DELIVERY,
        broker: tx.broker ?? "Groww",
        quantity,
        buyAvgPrice,
        buyCost,
        sellPrice,
        sellValue,
        chargesAndTaxes,
        grossPnl,
        netPnl,
        returnPercent,
      };
    });

    let totalSellValue = 0;
    let totalBuyCost = 0;
    let totalChargesAndTaxes = 0;
    let totalGrossPnl = 0;
    let totalNetPnl = 0;
    let winningTrades = 0;
    let losingTrades = 0;

    for (const trade of trades) {
      totalSellValue += trade.sellValue;
      totalChargesAndTaxes += trade.chargesAndTaxes;
      if (trade.buyCost !== null) totalBuyCost += trade.buyCost;
      if (trade.grossPnl !== null) totalGrossPnl += trade.grossPnl;
      if (trade.netPnl !== null) {
        totalNetPnl += trade.netPnl;
        if (trade.netPnl >= 0) winningTrades++;
        else losingTrades++;
      }
    }

    return {
      summary: {
        totalTrades: trades.length,
        winningTrades,
        losingTrades,
        totalSellValue,
        totalBuyCost,
        totalGrossPnl,
        totalChargesAndTaxes,
        totalNetPnl,
      },
      trades,
    };
  }

  async getDashboardMetrics(userId: string): Promise<ShareMarketDashboardDTO> {
    // 1. Fetch Current Holdings
    const holdings = await this.investmentHoldingRepository.find({
      where: { userId },
    });

    // 2. Fetch Realized P&L from Sell Transactions
    const sellTransactions = await this.investmentTransactionRepository.find({
      where: {
        userId,
        tradeType: TradeType.SELL,
        realizedPnl: Not(IsNull()),
      },
    });

    // 3. Calculate Core KPIs
    let totalInvestment = 0;
    let portfolioValue = 0;

    // In a real scenario, today's P&L requires fetching live LTP minus yesterday's close.
    // No daily market feed is connected, so don't report a misleading zero.
    const todaysPnl = null;

    // Calculate Asset Allocation grouped by categoryTag (e.g., Large Cap, Mid Cap)
    // Fall back to assetClass when categoryTag is null/empty
    const allocationMap = new Map<string, number>();

    holdings.forEach((holding) => {
      const invested = Number(holding.investedAmount);
      // When currentValue is 0, treat as equal to investedAmount (zero unrealized P&L)
      const current =
        Number(holding.currentValue) > 0
          ? Number(holding.currentValue)
          : invested;

      totalInvestment += invested;
      portfolioValue += current;

      // Grouping for the Donut Chart — fall back to assetClass if no categoryTag
      const category =
        holding.categoryTag && holding.categoryTag.trim() !== ""
          ? holding.categoryTag
          : holding.assetClass || "Uncategorized";
      allocationMap.set(category, (allocationMap.get(category) || 0) + current);
    });

    const unrealizedPnl = portfolioValue - totalInvestment;
    const realizedPnl = sellTransactions.reduce(
      (sum, tx) => sum + Number(tx.realizedPnl),
      0,
    );
    const totalReturns = unrealizedPnl + realizedPnl;

    // Aggregate MTF interest and BUY/SELL charges & taxes in a single query
    const feeRows = await this.investmentTransactionRepository
      .createQueryBuilder("tx")
      .select("tx.tradeType", "tradeType")
      .addSelect("COALESCE(SUM(tx.chargesAndTaxes), 0)", "total")
      .where("tx.userId = :userId", { userId })
      .andWhere("tx.tradeType IN (:...types)", {
        types: [TradeType.MTF_INTEREST, TradeType.BUY, TradeType.SELL],
      })
      .groupBy("tx.tradeType")
      .getRawMany<{ tradeType: TradeType; total: string }>();

    const feeByType = new Map<TradeType, number>(
      feeRows.map((row) => [row.tradeType, Number(row.total ?? 0)]),
    );
    const mtfInterestFromInvTx = feeByType.get(TradeType.MTF_INTEREST) ?? 0;
    const buyCharges = feeByType.get(TradeType.BUY) ?? 0;
    const sellCharges = feeByType.get(TradeType.SELL) ?? 0;
    const totalTradeCharges = buyCharges + sellCharges;

      // Include legacy/direct MTF interest EXPENSE rows from `transactions` that don't have
      // a paired MTF_INTEREST row in `investment_transactions` (avoids double-counting).
      const mtfTxRow = await this.dataSource
        .getRepository(Transaction)
        .createQueryBuilder("t")
        .select("COALESCE(SUM(t.amount), 0)", "total")
        .where("t.userId = :userId", { userId })
        .andWhere("t.type = :type", { type: TransactionType.EXPENSE })
        .andWhere("(t.merchant ILIKE :pattern OR t.note ILIKE :pattern)", {
          pattern: "%MTF%interest%",
        })
        .andWhere(
          `NOT EXISTS (
          SELECT 1 FROM "investment_transactions" it
          WHERE it."userId" = t."userId"
            AND it."tradeType" = :mtfType
            AND it."chargesAndTaxes" = t."amount"
            AND it."tradeDate" = t."transactionDate"
        )`,
          { mtfType: TradeType.MTF_INTEREST },
        )
        .getRawOne<{ total: string }>();

    const totalMtfInterest =
      mtfInterestFromInvTx + Number(mtfTxRow?.total ?? 0);

    // Aggregate net dividends received
    const dividendRow = await this.investmentTransactionRepository
      .createQueryBuilder("tx")
      .select(
        "COALESCE(SUM(COALESCE(tx.executionPrice, 0) * COALESCE(tx.quantity, 1) - COALESCE(tx.chargesAndTaxes, 0)), 0)",
        "total",
      )
      .where("tx.userId = :userId", { userId })
      .andWhere("tx.tradeType = :tradeType", { tradeType: TradeType.DIVIDEND })
      .getRawOne<{ total: string }>();

    const totalDividends = Number(dividendRow?.total ?? 0);

    // Aggregate open MTF borrowed principal from transactions
    const mtfBorrowRow = await this.dataSource
      .getRepository(Transaction)
      .createQueryBuilder("t")
      .select("COUNT(*)", "count")
      .addSelect("COALESCE(SUM(t.remainingAmount), 0)", "outstanding")
      .where("t.userId = :userId", { userId })
      .andWhere("t.type = :type", { type: TransactionType.BORROW })
      .andWhere("t.settlementStatus IN (:...statuses)", {
        statuses: ["OPEN", "PARTIAL"],
      })
      .andWhere("t.counterpartyName ILIKE :cp", { cp: "%MTF%" })
      .getRawOne<{ count: string; outstanding: string }>();

    const mtfBorrowedOutstanding = Number(mtfBorrowRow?.outstanding ?? 0);
    const mtfOpenLoansCount = Number(mtfBorrowRow?.count ?? 0);

    // Net returns after MTF interest, buy charges (sell charges already deducted from realizedPnl), plus dividends
    const netReturnsAfterCosts =
      totalReturns + totalDividends - totalMtfInterest - buyCharges;

    // Format Asset Allocation for the frontend
    const assetAllocation = Array.from(allocationMap.entries())
      .map(([category, value]) => ({
        category,
        value,
        percentage:
          portfolioValue > 0
            ? Number(((value / portfolioValue) * 100).toFixed(2))
            : 0,
      }))
      .sort((a, b) => b.value - a.value); // Sort largest to smallest

    // 4. Generate Portfolio Growth Chart Data from real transactions
    const portfolioGrowth = await this.generateGrowthData(userId);

    // 5. Fetch recent trades, dividends, and MTF interest for the activity ledger.
    const recentTransactions = await this.investmentTransactionRepository.find({
      where: [
        { userId, tradeType: TradeType.BUY },
        { userId, tradeType: TradeType.SELL },
        { userId, tradeType: TradeType.DIVIDEND },
        { userId, tradeType: TradeType.MTF_INTEREST },
      ],
      order: { tradeDate: "DESC" },
      take: 5,
      relations: ["holding"],
    });

    const recentActivity: RecentActivityItemDTO[] = recentTransactions.map(
      (tx) => ({
        id: tx.id,
        tradeType: tx.tradeType,
        tickerSymbol:
          tx.holding?.tickerSymbol ??
          tx.holding?.name ??
          (tx.tradeType === TradeType.MTF_INTEREST ? "MTF interest" : ""),
        quantity: Number(tx.quantity ?? 0),
        executionPrice: Number(tx.executionPrice ?? 0),
        tradeDate: tx.tradeDate,
        realizedPnl: tx.realizedPnl === null ? null : Number(tx.realizedPnl),
        chargesAndTaxes: Number(tx.chargesAndTaxes ?? 0),
        broker: tx.broker,
      }),
    );

    // 6. Top 5 active holdings (quantity > 0) by investedAmount DESC
    const topHoldingsRaw = await this.investmentHoldingRepository
      .createQueryBuilder("h")
      .where("h.userId = :userId", { userId })
      .andWhere("(COALESCE(h.deliveryQuantity, 0) + COALESCE(h.mtfQuantity, 0)) > 0")
      .orderBy("h.investedAmount", "DESC")
      .take(5)
      .getMany();

    const activePositionsCount = holdings.filter(
      (h) => Number(h.deliveryQuantity) + Number(h.mtfQuantity) > 0,
    ).length;

    const topHoldings: HoldingResponseDTO[] = topHoldingsRaw.map((h) =>
      this.mapHoldingToDTO(h),
    );

    return {
      kpis: {
        totalInvestment,
        portfolioValue,
        totalReturns,
        realizedPnl,
        unrealizedPnl,
        todaysPnl,
        activePositionsCount,
        closedPositionsCount: sellTransactions.length,
        totalMtfInterest,
        buyCharges,
        sellCharges,
        totalTradeCharges,
        totalDividends,
        mtfBorrowedOutstanding,
        mtfOpenLoansCount,
        netReturnsAfterCosts,
      },
      assetAllocation,
      portfolioGrowth,
      recentActivity,
      topHoldings,
    };
  }

  // Real portfolio growth data built from transaction history
  private async generateGrowthData(
    userId: string,
  ): Promise<{ date: string; invested: number; currentValue: number }[]> {
    const transactions = await this.investmentTransactionRepository.find({
      where: { userId },
      order: { tradeDate: "ASC" },
    });

    if (transactions.length === 0) {
      return [];
    }

    // Build running monthly aggregation
    const monthlyMap = new Map<
      string,
      { invested: number; currentValue: number }
    >();

    let runningInvested = 0;

    for (const tx of transactions) {
      const date = new Date(tx.tradeDate);
      const monthKey = date.toLocaleString("en-US", {
        month: "short",
        year: "2-digit",
      }); // e.g. "Nov '26"
      const formattedKey = `${date.toLocaleString("en-US", { month: "short" })} '${String(date.getFullYear()).slice(-2)}`;

      const amount = Number(tx.quantity ?? 0) * Number(tx.executionPrice ?? 0);

      if (tx.tradeType === TradeType.BUY) {
        runningInvested += amount;
      } else if (tx.tradeType === TradeType.SELL) {
        runningInvested -= amount;
        if (runningInvested < 0) runningInvested = 0;
      }
      // DIVIDEND and MTF_INTEREST don't change invested principal

      monthlyMap.set(formattedKey, {
        invested: runningInvested,
        // No live price feed: currentValue = investedAmount as safe fallback
        currentValue: runningInvested,
      });
    }

    return Array.from(monthlyMap.entries()).map(([date, values]) => ({
      date,
      ...values,
    }));
  }

  // Public: get all active holdings (qty > 0) for a user mapped to HoldingResponseDTO
  async getHoldings(userId: string): Promise<HoldingResponseDTO[]> {
    const holdings = await this.investmentHoldingRepository
      .createQueryBuilder("h")
      .where("h.userId = :userId", { userId })
      .andWhere("(COALESCE(h.deliveryQuantity, 0) + COALESCE(h.mtfQuantity, 0)) > 0")
      .orderBy("h.investedAmount", "DESC")
      .getMany();

    return holdings.map((h) => this.mapHoldingToDTO(h));
  }

  async getPortfolioHoldings(
    userId: string,
  ): Promise<PortfolioHoldingsResponseDTO> {
    const holdings = await this.investmentHoldingRepository.find({
      where: { userId },
    });

    let totalInvested = 0;
    let currentValue = 0;
    let activeHoldingsCount = 0;

    // We will aggregate these for the top progress bars
    const sectorExposure: Record<string, number> = {};
    const capAllocation: Record<string, number> = {};

    const enrichedHoldings = holdings.map((h) => {
      const totalQty = Number(h.deliveryQuantity) + Number(h.mtfQuantity);
      const invested = Number(h.investedAmount);

      // For MVP without live API, we assume currentValue is stored in DB.
      // In production, currentLtp would be fetched from a market data provider.
      const current = Number(h.currentValue);

      if (totalQty > 0) activeHoldingsCount++;
      totalInvested += invested;
      currentValue += current;

      // Grouping logic for the UI bars
      const sector = h.categoryTag || "Other"; // Assuming categoryTag holds Sector
      sectorExposure[sector] = (sectorExposure[sector] || 0) + current;

      return {
        id: h.id,
        name: h.name,
        tickerSymbol: h.tickerSymbol,
        quantity: totalQty,
        averagePrice: Number(h.averagePrice),
        investedAmount: invested,
        currentLtp: totalQty > 0 ? current / totalQty : 0,
        currentValue: current,
        unrealizedPnl: current - invested,
        pnlPercentage:
          invested > 0 ? ((current - invested) / invested) * 100 : 0,
        portfolioWeight: 0, // Will calculate after loop when total is known
      };
    });

    // Calculate Portfolio Weights and Percentages
    enrichedHoldings.forEach((h) => {
      h.portfolioWeight =
        currentValue > 0 ? (h.currentValue / currentValue) * 100 : 0;
    });

    // Convert raw values to percentages for the UI allocation bars
    for (const key in sectorExposure) {
      sectorExposure[key] = (sectorExposure[key] / currentValue) * 100;
    }

    const unrealizedPnl = currentValue - totalInvested;
    const overallReturnPercentage =
      totalInvested > 0 ? (unrealizedPnl / totalInvested) * 100 : 0;

    return {
      kpis: {
        totalInvested,
        currentValue,
        unrealizedPnl,
        overallReturnPercentage,
        totalHoldingsCount: holdings.length,
        activeHoldingsCount,
      },
      allocations: {
        sectors: sectorExposure,
        marketCaps: capAllocation, // Add logic based on your market cap data source
      },
      holdings: enrichedHoldings.sort(
        (a, b) => b.currentValue - a.currentValue,
      ), // Sort Highest Value First
    };
  }

  async getHoldingDetailsForSidebar(userId: string, holdingId: string) {
    const holding = await this.investmentHoldingRepository.findOne({
      where: { id: holdingId, userId },
    });

    if (!holding) {
      throw new NotFoundException("Holding not found");
    }

    // Fetch the trade history for the sidebar list
    const recentTrades = await this.investmentTransactionRepository.find({
      where: { userId, holdingId: holding.id },
      order: { tradeDate: "DESC" },
      take: 5, // Limit to recent trades for UI
    });

    const totalQty =
      Number(holding.deliveryQuantity) + Number(holding.mtfQuantity);

    return {
      holdingInfo: {
        ...holding,
        totalQuantity: totalQty,
        deliveryPercentage:
          totalQty > 0
            ? (Number(holding.deliveryQuantity) / totalQty) * 100
            : 0,
        mtfPercentage:
          totalQty > 0 ? (Number(holding.mtfQuantity) / totalQty) * 100 : 0,
      },
      recentTrades,
    };
  }

  private mapHoldingToDTO(holding: InvestmentHolding): HoldingResponseDTO {
    const invested = Number(holding.investedAmount);
    const current =
      Number(holding.currentValue) > 0
        ? Number(holding.currentValue)
        : invested;

    const unrealizedPnl = current > 0 ? current - invested : 0;
    const totalReturnsPercent =
      invested > 0 && current > 0 ? ((current - invested) / invested) * 100 : 0;

    return {
      id: holding.id,
      tickerSymbol: holding.tickerSymbol ?? "",
      name: holding.name,
      assetClass: holding.assetClass,
      deliveryQuantity: Number(holding.deliveryQuantity),
      mtfQuantity: Number(holding.mtfQuantity),
      averagePrice: Number(holding.averagePrice),
      investedAmount: invested,
      currentValue: current,
      unrealizedPnl,
      totalReturnsPercent,
    };
  }

  private assertPositiveNumber(
    value: number | undefined,
    field: string,
  ): asserts value is number {
    if (value === undefined || !Number.isFinite(value) || value <= 0) {
      throw new BadRequestException(`${field} must be a positive number.`);
    }
  }

  private assertNonNegativeNumber(
    value: number | undefined,
    field: string,
  ): asserts value is number | undefined {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new BadRequestException(`${field} must be a non-negative number.`);
    }
  }
}
