import { Module } from '@nestjs/common'
import { RedisModule } from '../redis/redis.module.js'
import { budgetLimitersProvider } from './budget-limiters.js'
import { BudgetService } from './budget.service.js'

/** The per-client budget charged for upstream misses. */
@Module({
  imports: [RedisModule],
  providers: [budgetLimitersProvider, BudgetService],
  exports: [BudgetService],
})
export class BudgetModule {}
