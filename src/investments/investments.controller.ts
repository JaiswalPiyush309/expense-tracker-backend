import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { AuthGuard } from "@nestjs/passport";
import { InvestmentsService } from "./investments.service.js";
import { CreateTradeDTO } from "./dto/create-trade.dto.js";
import { GrowwImportService } from "./groww-import.service.js";
import { FileInterceptor } from "@nestjs/platform-express";
import {
  HoldingResponseDTO,
  ShareMarketDashboardDTO,
} from "./interfaces/dashboard-metrics.interface.js";
import { CurrentUser } from "../auth/current-user.decorator.js";
import type { AuthUser } from "../auth/current-user.decorator.js";

@Controller("investments")
@UseGuards(AuthGuard("jwt"))
export class InvestmentsController {
  constructor(
    private readonly investmentsService: InvestmentsService,
    private readonly growwImportService: GrowwImportService,
  ) {}

  @Post("trade")
  async processTrade(
    @Body() createTradeDto: CreateTradeDTO,
    @CurrentUser() user: AuthUser,
  ) {
    createTradeDto.userId = user.userId;
    const transaction =
      await this.investmentsService.processTrade(createTradeDto);

    return {
      message: "Trade processed successfully",
      data: transaction,
    };
  }

  @Post("import/groww")
  @UseInterceptors(FileInterceptor("file"))
  async importGrowwTrades(
    @UploadedFile() file: Express.Multer.File,
    @Body("accountId") accountId: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    if (!file) {
      throw new BadRequestException("Groww export file is required.");
    }

    const importResults = await this.growwImportService.processTradeBook(
      user.userId,
      file.buffer,
      accountId,
    );

    return {
      message: "Groww import completed",
      data: importResults,
    };
  }

  @Get("dashboard")
  async getDashboardMetrics(
    @CurrentUser() user: AuthUser,
  ): Promise<ShareMarketDashboardDTO> {
    return this.investmentsService.getDashboardMetrics(user.userId);
  }

  @Get("mtf-interest")
  async getMtfInterestTransactions(@CurrentUser() user: AuthUser) {
    return this.investmentsService.getMtfInterestTransactions(user.userId);
  }

  @Get("profit-loss")
  async getProfitLoss(@CurrentUser() user: AuthUser) {
    return this.investmentsService.getProfitLoss(user.userId);
  }

  @Get("holdings")
  async getHoldings(
    @CurrentUser() user: AuthUser,
  ): Promise<HoldingResponseDTO[]> {
    return this.investmentsService.getHoldings(user.userId);
  }

  @Get("holdings/summary")
  async getPortfolioHoldings(@CurrentUser() user: AuthUser) {
    return this.investmentsService.getPortfolioHoldings(user.userId);
  }

  @Get("holdings/:id/details")
  async getHoldingDetails(
    @CurrentUser() user: AuthUser,
    @Param("id") id: string,
  ) {
    return this.investmentsService.getHoldingDetailsForSidebar(user.userId, id);
  }
}
