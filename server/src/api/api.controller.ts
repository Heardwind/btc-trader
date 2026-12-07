import { Controller, Get, Param, ParseIntPipe, Query } from '@nestjs/common';
import { ReportingService } from './reporting.service';

@Controller('api')
export class ApiController {
  constructor(private readonly r: ReportingService) {}

  @Get('overview')
  overview() {
    return this.r.overview();
  }

  @Get('candles')
  candles(@Query('hours') hours?: string) {
    return this.r.candles(Math.min(Number(hours) || 168, 24 * 90));
  }

  @Get('feed')
  feed(@Query('portfolioId') pid?: string, @Query('limit') limit?: string) {
    return this.r.feed(pid ? Number(pid) : null, Math.min(Number(limit) || 100, 500));
  }

  @Get('backtests')
  backtests() {
    return this.r.backtests();
  }

  @Get('comparison')
  comparison() {
    return this.r.comparison();
  }

  @Get('portfolios/:id/equity')
  equity(@Param('id', ParseIntPipe) id: number, @Query('range') range?: string) {
    return this.r.equity(id, range ?? 'all');
  }

  @Get('portfolios/:id/fills')
  fills(@Param('id', ParseIntPipe) id: number) {
    return this.r.fillMarkers(id);
  }

  @Get('portfolios/:id/state')
  state(@Param('id', ParseIntPipe) id: number) {
    return this.r.state(id);
  }
}
