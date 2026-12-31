# OHF monitoring for the Nomad job

This is an offline renderer for reviewing changes in the owning infrastructure
repositories. It does not contact Nomad or Grafana. The local example uses
synthetic ports, hostnames and a folder. Confirm them from the deployment
before generating a real candidate. Keep inventory and generated output
outside this checkout.

## Establish the target map

1. Check the [release](../../.github/workflows/release.yml) and the
   Ansible-managed `ma-proxy` job together. From an authorized operator
   session, use `nomad job status ma-proxy`, `nomad deployment status <id>`
   and `nomad alloc status <id>` to compare desired group counts, node
   placements, private port bindings and running images. Do not export
   entire job or allocation descriptions into review artifacts.
2. Use the desired slots from inventory, including unavailable workers.
   Confirm each slot has a stable host and loopback port through replacement.
   A temporary canary must not overwrite the incumbent's series. If ports or
   node assignments move, stop here. The deployment owner needs to provide
   stable private listeners or allocation-aware discovery with stable slot
   identities. Telegraf adds the URL as a label, so changing the URL splits
   the series. Never scrape nginx, a service VIP or a public endpoint.
3. On the host, verify the released commit at `/__version__`, JSON from
   `curl -fsS "$worker/metrics"` and Prometheus text from
   `curl -fsS -H 'Accept: text/plain; version=0.0.4' "$worker/metrics"`.
   Verify public ingress denies both representations. Inventory hostnames
   must match Telegraf's global host tag. Use one environment per shared
   registration queue. Check existing inputs and Grafana UIDs for overlap.

## Render and test

With the repository Node version and frozen dependencies installed, create
a private JSON file in the following shape. The keys under each host are
stable slot names. Their values are integer loopback ports.

```json
{
  "environment": "test",
  "folderUID": "local",
  "datasourceUid": "local-vm",
  "namespace": "default",
  "hosts": { "a": { "0": 3000 }, "b": { "0": 3000 } }
}
```

```sh
node observability/nomad/render.mjs /path/to/slots.json /path/to/new-directory
TEST_VM=1 TEST_GRAFANA=1 node --test observability/nomad/render.test.mjs
```

The destination must be new. The tests start disposable VictoriaMetrics and
Grafana containers on loopback. They check alert discovery, creation, updates
and pause preservation. They also check all 28 dashboard queries and 13 alert
queries, including absence, recovery, startup events, negative expiry,
counter resets, zero traffic and shared queues. The [source rules](../prometheus/rules.yml)
and [dashboard](../grafana/dashboards/proxy.json) remain the common definitions.

## Canary collection

In the OHF Ansible inventory, merge each generated host variable into the
corresponding host. At the existing definition of `telegraf_prometheus_inputs`,
append `ma_proxy_prometheus_inputs | default([])` to the existing list
expression. Preserve unrelated inputs and avoid self-reference. Derive the
slot map from the same variables as the Nomad job. Regenerate the inputs and
the expected-worker queries together whenever placement or count changes.

Run the owning repository's syntax and lint checks. Render one host and review
the effective Telegraf configuration before applying the baseline Telegraf
role on a staging canary. An image-only release does not run that role.
Verify one URL per slot, 15-second scrapes, a five-second timeout, metric
version 2, the explicit Accept header and no credentials in labels.
Compare `telegraf --test --input-filter prometheus` with VictoriaMetrics.

The local Telegraf 1.36.4 InfluxDB output and VictoriaMetrics 1.126.0 stored
`prometheus_process_start_time_seconds`, `prometheus_ma_proxy_http_requests_total`
and `prometheus_ma_proxy_http_request_duration_seconds_{bucket,sum,count}`.
Confirm the same names and units on staging, including `le="+Inf"` equal
to count. Verify exactly one recent series per expected identity with
`count by (host,instance) (present_over_time(prometheus_process_start_time_seconds{job="ma-proxy",environment="staging"}[60s]))`.
Compare with the desired map. Inspect scrape cost, flush delay and cardinality
over a traffic cycle. Start with the [fully populated exporter sample count](../../docs/METRICS.md#request-and-runtime-telemetry)
per worker and budget separately for runtime series and ingestion overhead.
Restart one worker and check that only its counters reset.

## Grafana and rollback

Review the dashboard and alert files in the matching Grafana Cloud repository
directories. Confirm the VictoriaMetrics datasource UID, namespace, folder,
rule group interval and pause support before syncing. The dashboard URL is
`https://openhomefoundation.grafana.net/d/ma-proxy-<environment>`.
Use a group interval of at most 30 seconds to leave scheduling margin
after 60 seconds of missing data. A query match returns one, reduced to
the last value and evaluated above zero. Empty results are healthy and
execution failures enter Error. The absence query generates a match for
each missing slot even when the entire fleet disappears. If all slots on
one host disappear, compare that host's baseline CPU and memory samples
before diagnosing an application failure.

### Provision paused rules

The files in `resources/alertrules/` use prefixes 40 through 52 so the OHF
glob `[0-9][0-9]-*.json` finds all 13 rules. Use the JSON `uid` for API calls.
Remove any earlier unnumbered copies from the review directory and check
that each UID occurs once. Run the following procedure only against the
intended environment's reviewed files.

1. Confirm `isPaused: true` in each file. Send
   `GET /api/v1/provisioning/alert-rules/<uid>` to check for an existing rule.
2. For a missing UID (404), send the file as JSON with
   `POST /api/v1/provisioning/alert-rules`. Expect 201. Grafana 12.1.1
   returns 404 for a PUT to a missing rule.
3. For an existing rule (200), confirm its folder and ownership before
   sending `PUT /api/v1/provisioning/alert-rules/<uid>`. Expect 200.
   Reapplying the generated file will pause an active rule.
4. On both writes, use `Content-Type: application/json` and the OHF header
   `X-Disable-Provenance: true`. Read the rule back by UID and verify the
   intended changes and `isPaused: true`. Stop on unexpected responses or
   a pause mismatch. Verify the procedure in staging before Cloud rollout.

### Verify and roll back

Keep all rules paused until an isolated staging evaluation is available.
Verify one worker disappears and recovers while others remain observable.
Check increasing 2xx counts with stable 5xx counts after recovery. Use
synthetic events for secret-related tests. Compare all [alert runbooks](../README.md#alert-runbooks)
with the evaluation results. Obtain approval before production rollout or
notification changes.

To roll back, pause the group, revert only the new rules and dashboard,
then restore the previous inventory lists and reapply Telegraf. Confirm
unrelated host samples continue and proxy scrapes stop. Only then retire
any dedicated listeners. Leave the image and JSON metrics endpoint in place.
