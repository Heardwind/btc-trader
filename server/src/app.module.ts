import { Logger, Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { existsSync } from 'fs';
import { join } from 'path';
import { ApiController } from './api/api.controller';
import { ReportingService } from './api/reporting.service';
import { DbService } from './db/db.service';
import { EngineService } from './engine/engine.service';
import { MarketDataService } from './market/market-data.service';

const webDist = join(__dirname, '..', '..', 'web', 'dist');

@Module({
  imports: existsSync(webDist) ? [ServeStaticModule.forRoot({ rootPath: webDist, exclude: ['/api/{*path}'] })] : [],
  controllers: [ApiController],
  providers: [DbService, MarketDataService, EngineService, ReportingService],
})
export class AppModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('App');
  constructor(private readonly db: DbService, private readonly market: MarketDataService, private readonly engine: EngineService) {}

  async onApplicationBootstrap() {
    await this.db.init();
    this.log.log('database ready; syncing market data…');
    await this.market.start();
    await this.engine.start();
    this.log.log('paper engine running (PAPER mode, public market data only)');
  }

  onApplicationShutdown() {
    this.engine.stop();
    this.market.stop();
  }
}
