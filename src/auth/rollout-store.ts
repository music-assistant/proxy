import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'

export function cohort(clientId: string): number {
  return Number(
    createHash('sha256')
      .update('ma-proxy-rollout-v1:' + clientId)
      .digest()
      .readBigUInt64BE(0) % 1_000_000n,
  )
}

export interface Policy {
  revision: number
  enabled: boolean
  threshold: number
  rate: number
  burst: number
}

export const POLICY_KEY = 'auth:rollout:v1'
const leaseKey = (id: string): string => POLICY_KEY + ':lease:' + id

// Credit is in 1/3,600,000ths of an admission. A single state record prevents
// partial policy updates and keeps the entire refill calculation in Valkey.
const SCRIPT = `
local action=ARGV[1]
local clock=redis.call('TIME')
local now=tonumber(clock[1])*1000+math.floor(tonumber(clock[2])/1000)
local unit=3600000
local function valid(n,min,max)
 return type(n)=='number' and n>=min and n<=max and n==math.floor(n)
end
local function check(p)
 assert(valid(p.revision,1,2147483647) and type(p.enabled)=='boolean'
   and valid(p.threshold,0,1000000) and valid(p.rate,1,1000000)
   and valid(p.burst,1,1000000) and valid(p.credit,0,p.burst*unit)
   and valid(p.at,1,9999999999999),'invalid registration policy')
end
local raw=redis.call('GET',KEYS[1])
if action=='init' then
 assert(not raw,'already initialized')
 local p={revision=1,enabled=false,threshold=1000,rate=1000,burst=20,credit=0,at=now}
 local encoded=cjson.encode(p)
 redis.call('SET',KEYS[1],encoded)
 return encoded
end
assert(raw,'missing registration policy')
local p=cjson.decode(raw)
check(p)
local cap=p.burst*unit
if p.enabled then
 local elapsed=math.min(math.max(0,now-p.at),math.ceil(cap/p.rate))
 p.credit=math.min(cap,p.credit+elapsed*p.rate)
end
p.at=math.max(p.at,now)
if action=='read' then return cjson.encode(p) end
if action=='update' then
 assert(p.revision==tonumber(ARGV[2]),'stale revision')
 assert(ARGV[3]=='on' or ARGV[3]=='paused','invalid mode')
 p.lastDebit=nil
 p.revision=p.revision+1
 p.enabled=ARGV[3]=='on'
 p.threshold=tonumber(ARGV[4])
 p.rate=tonumber(ARGV[5])
 p.burst=tonumber(ARGV[6])
 p.credit=math.min(p.credit,p.burst*unit)
 check(p)
elseif action=='reserve' then
 local reason=nil
 if redis.call('EXISTS',KEYS[2])==1 then reason='busy'
 elseif not p.enabled then reason='paused'
 elseif tonumber(ARGV[2])>=p.threshold then reason='cohort'
 elseif p.credit<unit then reason='capacity' end
 if reason then return {reason,cjson.encode(p)} end
 redis.call('SET',KEYS[2],ARGV[3],'PX',30000)
 p.lastDebit=ARGV[3]
 p.credit=p.credit-unit
elseif action=='refund' then
 if redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
 redis.call('DEL',KEYS[2])
 -- A later debit may have consumed a refill. Returning an earlier credit
 -- could exceed burst. Policy edits and recovery also invalidate refunds.
 if p.lastDebit~=ARGV[2] then return 0 end
 p.lastDebit=nil
 p.credit=math.min(cap,p.credit+unit)
else return redis.error_reply('invalid operation') end
local encoded=cjson.encode(p)
redis.call('SET',KEYS[1],encoded)
if action=='reserve' then return {'admitted',encoded} end
return encoded
`

export async function policyCommand(redis: Redis, args: string[]): Promise<Policy> {
  const [action] = args
  if (!(
    (args.length === 1 && (action === 'read' || action === 'init')) ||
    (action === 'update' &&
      args.length === 6 &&
      [args[1], ...args.slice(3)].every((v) => /^\d+$/.test(v)))
  ))
    throw new Error('Use init, read or update REVISION on|paused THRESHOLD RATE BURST')
  return JSON.parse((await redis.eval(SCRIPT, 1, POLICY_KEY, ...args)) as string) as Policy
}

export async function reserveRegistration(
  redis: Redis,
  id: string,
  owner: string,
): Promise<{ decision: string; policy: Policy }> {
  const [decision, raw] = (await redis.eval(
    SCRIPT,
    2,
    POLICY_KEY,
    leaseKey(id),
    'reserve',
    cohort(id),
    owner,
  )) as [string, string]
  return { decision, policy: JSON.parse(raw) as Policy }
}

export async function finishRegistration(
  redis: Redis,
  id: string,
  owner: string,
  duplicate: boolean,
): Promise<void> {
  const lease = leaseKey(id)
  if (duplicate) await redis.eval(SCRIPT, 2, POLICY_KEY, lease, 'refund', owner)
  else
    await redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
      1,
      lease,
      owner,
    )
}
