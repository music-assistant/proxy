# Music Assistant Proxy monitoring

The [metric reference](../docs/METRICS.md) defines event boundaries and label domains. These assets are examples for a private network. They configure no notification destinations. The local fixture generates synthetic events against two instances of the built Nest MetricsModule and never contacts a provider or database.

For the Ansible-owned Nomad deployment, use the [OHF integration procedure](nomad/README.md). The following Prometheus setup is for standalone testing.

## Reproduce locally

With Docker Compose v2, the repository Node version and Corepack, run from the repository root.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm build
bash observability/check --smoke
```

The check uses digest-pinned Prometheus 3.5.0, Grafana 12.1.1 and Node 26.15.1. It needs free loopback ports 19090 and 13000. Without `--smoke` it validates Compose, dashboard structure, Prometheus config, rules and rule fixtures. The smoke run also checks two healthy targets, the provisioned UID and datasource, and every panel expression with all filters selected through Grafana's query proxy. It verifies idle shares are absent, forces synthetic 429 and 5xx events and a 10-day Apple expiry on worker A, observes one firing expiry alert, then verifies alert resolution and consecutive worker A scrapes with rising 2xx and stable 5xx counts. Cleanup removes only its own Compose project and volumes.

For an interactive session use the following commands in this directory.

```sh
docker compose up -d
node verify.mjs idle
docker compose kill -s HUP worker-b
docker compose kill -s USR2 worker-a
node verify.mjs outage
docker compose kill -s HUP worker-a
node verify.mjs traffic
docker compose down -v
```

Inspect the [dashboard](http://127.0.0.1:13000/d/ma-proxy) and [targets](http://127.0.0.1:19090/targets) before teardown. The worker signal handlers change fixture modes. The fixture intentionally emits store errors and fail-open events to exercise panels. Anonymous viewing is for this local stack only.

## Provision and roll back

1. Copy [the scrape example](prometheus/prometheus.yml) into private Prometheus configuration. Substitute one reachable private host and port per worker. Preserve the job `ma-proxy` and unique `instance` labels. Keep one shared queue per job. Never use the frontend load balancer. Block public access to metrics and both monitoring services.
2. Mount [rules.yml](prometheus/rules.yml) alongside the configuration, check both with promtool, then reload Prometheus with SIGHUP. Check `up{job="ma-proxy"}` and confirm two different instances in the fixture. A target removed from configuration becomes absent and needs a separate inventory check.
3. Mount the contents of [provisioning](grafana/provisioning) under `/etc/grafana/provisioning` and [dashboards](grafana/dashboards) at `/var/lib/grafana/dashboards`, read-only. Set the actual private Prometheus URL in the datasource. Keep datasource UID `ma-proxy-prom` and dashboard UID `ma-proxy`. Restart Grafana for provisioning changes. File changes are polled every 15 seconds. The dashboard refreshes every 15 seconds and uses five-minute rates.
4. To roll back, remove the dashboard JSON while its provider is running, verify removal after refresh, remove that provider and the datasource from provisioning and delete the dedicated datasource if unused. Restore the prior scrape and rule configuration and reload. Revert application instrumentation independently if necessary.

## Alert runbooks

These are starting thresholds. Compare a full traffic cycle with expected batch jobs, provider quotas, latency objectives and maintenance windows before enabling routing. Tune floors and hold times in [rules.yml](prometheus/rules.yml), update [the tests](prometheus/tests.yml) and rerun the check. Rates handle resets before aggregation. Event rules check for increases, positive first samples and recently restarted workers. A scrape gap can repeat an event warning. Events lost entirely between scrapes cannot be recovered. Unknown readings are gaps. Check worker availability first. Follow the [operations runbook](../docs/RUNBOOK.md) for recovery procedures.

### ProxyWorkerDown

Critical after a configured target fails scrapes for two minutes. Check the target error, private connectivity and worker heartbeat. Restart an unhealthy worker using the drain procedure and verify the next scrape succeeds.

### ProxyHttpErrors

Critical when 5xx exceeds 5% of completed responses for ten minutes using ten-minute rates above one response/s. Break down by route, correlate provider outcomes and store failures with releases, and roll back a confirmed regression.

### ProxySlowResponses

Warning when the ten-minute p95 exceeds five seconds for ten minutes above one completed response/s. Durations include disconnects. Compare upstream latency, join waits, event loop lag and aggregate deadlines. Relieve saturation before raising limits.

### ProxyProviderThrottled

Warning above 0.1 upstream 429/s per provider over five minutes for five minutes. Check cool-downs, retry behavior and quota use. Reduce background work and respect provider retry intervals.

### ProxyIncompleteAggregates

Warning above 10% incomplete per kind for ten minutes on ten-minute rates above 0.1 answers/s. Inspect first deferrals, mirror failures, fan-out and the five-second deadline. Restore mirror access or correct capacity constraints.

### ProxyFleetRefusals

Warning on a refusal in the last five minutes. Compare priority and provider with quota usage, state Valkey availability and local rest. Reduce background traffic before adjusting the fleet cap.

### ProxyPostgresDown

Critical once observed primary downtime exceeds 900 seconds. Check primary connectivity, saturation and replica health. Follow the database recovery procedure, then confirm downtime returns to zero.

### ProxyFailOpen

Warning on any successfully signed fail-open issuance in five minutes. The legacy lookup counter can also include failed signing attempts. Check database connectivity and the revoked-set heartbeat. Restore lookups, confirm normal issuance and inspect pending registrations.

### ProxyStoreErrors

Warning when a store and operation have a positive five-minute error rate for ten minutes. Check Valkey memory policy, timeouts, connection pools and Postgres migrations. Confirm the rate clears after recovery.

### ProxyQueueGrowth

Warning when the fifteen-minute change of the shared maximum stays positive for ten minutes with a current sample. Missing depth breaks the hold. Check the drain lock, Postgres and dead-letter causes. Preserve failed entries for investigation. Missing samples may mean state maintenance failed.

### ProxySecretEcho

Critical on any detected echo in five minutes, including a positive initial scrape. Identify the affected provider, contain exposure, follow [security reporting](../SECURITY.md) and rotate affected credentials. Never copy raw responses or credentials into tickets.

### ProxyMintFailures

Warning after an estimated three or more failed exchanges per minter across workers in ten minutes. Workers younger than ten minutes contribute their current total, including failures before the first scrape. Older workers contribute the ten-minute increase. Check token endpoint availability, credential configuration and backoff. Confirm refresh successes resume.

### ProxyAppleExpiry

Warning immediately below 14 whole days, including expired tokens. Renew the developer JWT and roll workers using the credential procedure. Confirm expiry on each worker. An absent gauge means unconfigured or unreadable, so verify expected configuration separately.
