import { Logger, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { existsSync } from 'fs';
import { join } from 'path';
import { config } from './config';
import { ApiController } from './api/api.controller';
import { ReportingService } from './api/reporting.service';
import { DbService } from './db/db.service';
import { EngineService } from './engine/engine.service';
import { MarketDataService } from './market/market-data.service';
import { FuturesController, FuturesReportingService } from './futures/futures.controller';
import { FuturesEngineService } from './futures/futures-engine.service';
import { FuturesMarketService } from './futures/futures-market.service';
import { LiveController, LiveService } from './live/live.controller';
import { LiveConnectionController } from './live/connection.controller';

const webDist = join(__dirname, '..', '..', 'web', 'dist');

@Module({
  imports: existsSync(webDist) ? [ServeStaticModule.forRoot({ rootPath: webDist, exclude: ['/api/{*path}'] })] : [],
  controllers: [ApiController, FuturesController, LiveConnectionController, LiveController],
  providers: [DbService, MarketDataService, EngineService, ReportingService, FuturesMarketService, FuturesEngineService, FuturesReportingService, LiveService],
})
export class AppModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('App');
  constructor(
    private readonly db: DbService,
    private readonly market: MarketDataService,
    private readonly engine: EngineService,
    private readonly futMarket: FuturesMarketService,
    private readonly futEngine: FuturesEngineService,
    private readonly live: LiveService,
  ) {}

  async onApplicationBootstrap() {
    await this.db.init();
    this.log.log('database ready; syncing market data…');
    await this.market.start();
    await this.engine.start();
    await this.futMarket.start();
    await this.futEngine.start();
    await this.live.start();
    this.log.log(`paper engines running (spot + USDⓈ-M futures; PAPER mode). Live execution: testnet accounts only${config.live.productionEnabled ? ' + PRODUCTION (LIVE_PRODUCTION_ENABLED=true)' : '; production disabled'}`);
  }

  onApplicationShutdown() {
    this.engine.stop();
    this.market.stop();
    this.futEngine.stop();
    this.futMarket.stop();
    this.live.stop();
  }
}
