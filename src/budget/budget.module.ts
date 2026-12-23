import { Module } from '@nestjs/common'
import { RedisModule } from '../redis/redis.module.js'
import { budgetLimitersProvider } from './budget-limiters.js'
import { BudgetService } from './budget.service.js'
import { FleetCapService, fleetLimitersProvider } from './fleet-cap.js'

/** The per-client budget charged for upstream misses, and the fleet cap per upstream. */
@Module({
  imports: [RedisModule],
  providers: [budgetLimitersProvider, BudgetService, fleetLimitersProvider, FleetCapService],
  exports: [BudgetService, FleetCapService],
})
export class BudgetModule {}
