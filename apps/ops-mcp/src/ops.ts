// Read-only queries over Prometheus and Loki for incident questions. The MCP
// server (server.ts) exposes these as tools; the model does the reasoning.
export interface OpsConfig {
  prometheusUrl: string;
  lokiUrl: string;
}

const H = "http_request_duration_seconds";

// "2026-12-26T20:03:00Z", "20:03" / "20:03:30" (today, local time), "now", "-15m" / "-2h".
export function parseTime(input: string, now = new Date()): Date {
  const s = input.trim();
  if (s === "now") return now;
  const rel = /^-(\d+)([smh])$/.exec(s);
  if (rel)
    return new Date(
      now.getTime() -
        Number(rel[1]) * { s: 1e3, m: 6e4, h: 36e5 }[rel[2] as "s" | "m" | "h"],
    );
  const hm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (hm)
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      +hm[1],
      +hm[2],
      +(hm[3] ?? 0),
    );
  const d = new Date(s);
  if (Number.isNaN(d.getTime()))
    throw new Error(
      `cannot read time "${input}": use ISO-8601, HH:MM, now or -15m`,
    );
  return d;
}

async function get(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok)
    throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
  return (await res.json()).data;
}

export async function promInstant(cfg: OpsConfig, query: string, at: Date) {
  const p = new URLSearchParams({ query, time: String(at.getTime() / 1000) });
  return (await get(`${cfg.prometheusUrl}/api/v1/query?${p}`)).result as {
    metric: Record<string, string>;
    value: [number, string];
  }[];
}

export async function promRange(
  cfg: OpsConfig,
  query: string,
  start: Date,
  end: Date,
  stepSec = 15,
) {
  const p = new URLSearchParams({
    query,
    start: String(start.getTime() / 1000),
    end: String(end.getTime() / 1000),
    step: String(stepSec),
  });
  return (await get(`${cfg.prometheusUrl}/api/v1/query_range?${p}`)).result as {
    metric: Record<string, string>;
    values: [number, string][];
  }[];
}

export interface LogLine {
  ts: string;
  service: string;
  [k: string]: unknown;
}

export async function searchLogs(
  cfg: OpsConfig,
  o: {
    service?: string;
    level?: string;
    contains?: string;
    query?: string;
    start: Date;
    end: Date;
    limit?: number;
  },
): Promise<LogLine[]> {
  const sel = [
    `service=~"${o.service ?? ".+"}"`,
    ...(o.level ? [`level=~"${o.level}"`] : []),
  ].join(",");
  const query =
    o.query ??
    `{${sel}}${o.contains ? ` |= ${JSON.stringify(o.contains)}` : ""}`;
  const p = new URLSearchParams({
    query,
    start: String(o.start.getTime() * 1e6),
    end: String(o.end.getTime() * 1e6),
    limit: String(o.limit ?? 200),
    direction: "forward",
  });
  const streams = (await get(`${cfg.lokiUrl}/loki/api/v1/query_range?${p}`))
    .result as { stream: Record<string, string>; values: [string, string][] }[];
  const lines = streams.flatMap((s) =>
    s.values.map(([ns, raw]) => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw);
      } catch {
        body = { msg: raw };
      }
      return {
        ...body,
        service: String(body.service ?? s.stream.service),
        ts: new Date(Number(BigInt(ns) / 1_000_000n)).toISOString(),
      } as LogLine;
    }),
  );
  return lines.sort((a, b) => a.ts.localeCompare(b.ts));
}

export function traceCorrelationId(
  cfg: OpsConfig,
  id: string,
  o: { start: Date; end: Date },
) {
  return searchLogs(cfg, {
    ...o,
    query: `{service=~".+"} |= ${JSON.stringify(id)} | json | correlation_id=${JSON.stringify(id)}`,
    limit: 500,
  });
}

const normalise = (m: string) =>
  m
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      ":id",
    )
    .replace(/\b\d{3,}\b/g, ":n");

export async function incidentSummary(
  cfg: OpsConfig,
  o: { at: Date; service?: string; windowMinutes?: number },
) {
  const w = o.windowMinutes ?? 10;
  const start = new Date(o.at.getTime() - w * 60_000);
  const end = new Date(o.at.getTime() + w * 60_000);
  const W = `${2 * w}m`;
  const f = o.service ? `service="${o.service}",` : "";
  const errors: string[] = [];
  const safe = async <T>(
    name: string,
    p: Promise<T>,
    fallback: T,
  ): Promise<T> =>
    p.catch((e: Error) => {
      errors.push(`${name}: ${e.message}`);
      return fallback;
    });

  const [ratio, down, counts, rate, signals, logs] = await Promise.all([
    safe(
      "prometheus",
      promRange(
        cfg,
        `sum by (service, route) (rate(${H}_count{${f}status=~"5.."}[1m])) / sum by (service, route) (rate(${H}_count{${f.replace(/,$/, "")}}[1m]))`,
        start,
        end,
      ),
      [],
    ),
    safe(
      "prometheus",
      promInstant(cfg, `min by (instance) (min_over_time(up[${W}]))`, end),
      [],
    ),
    safe(
      "prometheus",
      promInstant(
        cfg,
        `sum by (service, route, status) (increase(${H}_count{${f}status=~"5..|429"}[${W}])) > 0`,
        end,
      ),
      [],
    ),
    safe(
      "prometheus",
      promRange(cfg, `sum by (service) (rate(${H}_count[1m]))`, start, end, 30),
      [],
    ),
    safe(
      "prometheus",
      Promise.all([
        promInstant(
          cfg,
          `max by (schema) (max_over_time(outbox_oldest_unpublished_seconds[${W}]))`,
          end,
        ),
        promInstant(
          cfg,
          `max by (group) (max_over_time(stream_consumer_lag[${W}]))`,
          end,
        ),
        promInstant(
          cfg,
          `max by (group) (max_over_time(stream_dlq_length[${W}]))`,
          end,
        ),
        promInstant(
          cfg,
          `max(max_over_time(orders_oldest_overdue_seconds[${W}]))`,
          end,
        ),
        promInstant(
          cfg,
          `max by (service) (max_over_time(nodejs_eventloop_lag_p99_seconds[${W}]))`,
          end,
        ),
        promInstant(
          cfg,
          `sum by (outcome) (increase(reserve_outcomes_total[${W}])) > 0`,
          end,
        ),
      ]),
      [[], [], [], [], [], []],
    ),
    safe(
      "loki",
      searchLogs(cfg, {
        service: o.service,
        level: "error|warn",
        start,
        end,
        limit: 1000,
      }),
      [],
    ),
  ]);

  const error_ratio_peaks = ratio
    .map((s) => {
      const [t, v] = s.values.reduce(
        (m, x) => (Number(x[1]) > Number(m[1]) ? x : m),
        [0, "0"] as [number, string],
      );
      return {
        service: s.metric.service,
        route: s.metric.route,
        peak_ratio: Math.round(Number(v) * 1000) / 1000,
        peak_at: new Date(t * 1000).toISOString(),
      };
    })
    .filter((p) => p.peak_ratio > 0)
    .sort((a, b) => b.peak_ratio - a.peak_ratio)
    .slice(0, 10);

  const targets_down = down
    .filter((r) => Number(r.value[1]) === 0)
    .map((r) => r.metric.instance)
    .sort();
  const error_and_shed_counts = counts
    .map((r) => ({ ...r.metric, count: Math.round(Number(r.value[1])) }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const request_rate_drops = rate.flatMap((s) => {
    const vals = s.values.map((v) => Number(v[1]));
    const max = Math.max(...vals),
      min = Math.min(...vals);
    return max > 1 && min < max * 0.1
      ? [
          {
            service: s.metric.service,
            from_per_sec: Math.round(max),
            to_per_sec: Math.round(min * 10) / 10,
          },
        ]
      : [];
  });

  const vec = (
    rs: { metric: Record<string, string>; value: [number, string] }[],
    key: string,
  ) =>
    Object.fromEntries(
      rs.map((r) => [
        r.metric[key] ?? "all",
        Math.round(Number(r.value[1]) * 1000) / 1000,
      ]),
    );
  const [outbox, lag, dlq, overdue, loop, outcomes] = signals;
  const pipeline = {
    outbox_oldest_unpublished_seconds_max: vec(outbox, "schema"),
    consumer_lag_max: vec(lag, "group"),
    dlq_length_max: vec(dlq, "group"),
    oldest_overdue_order_seconds_max: vec(overdue, "x").all ?? 0,
    event_loop_lag_p99_seconds_max: vec(loop, "service"),
    reserve_outcomes: vec(outcomes, "outcome"),
  };

  const groups = new Map<
    string,
    {
      service: string;
      level: unknown;
      context: unknown;
      message: string;
      count: number;
      first: string;
      last: string;
      sample_correlation_ids: string[];
    }
  >();
  for (const l of logs) {
    const message = normalise(
      String(l.msg ?? (l as { message?: string }).message ?? ""),
    );
    const key = `${l.service}|${l.context}|${message}`;
    const g = groups.get(key) ?? {
      service: l.service,
      level: l.level,
      context: l.context,
      message,
      count: 0,
      first: l.ts,
      last: l.ts,
      sample_correlation_ids: [],
    };
    g.count++;
    g.last = l.ts;
    const id = l.correlation_id as string | undefined;
    if (
      id &&
      g.sample_correlation_ids.length < 5 &&
      !g.sample_correlation_ids.includes(id)
    )
      g.sample_correlation_ids.push(id);
    groups.set(key, g);
  }
  const top_error_logs = [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const observations: string[] = [];
  for (const p of error_ratio_peaks
    .filter((p) => p.peak_ratio >= 0.01)
    .slice(0, 3))
    observations.push(
      `${p.service} ${p.route} 5xx peaked at ${Math.round(p.peak_ratio * 100)}% at ${p.peak_at}`,
    );
  for (const t of targets_down)
    observations.push(
      `${t} was down (metrics scrape failed) during the window`,
    );
  for (const d of request_rate_drops)
    observations.push(
      `${d.service} traffic fell from ~${d.from_per_sec}/s to ${d.to_per_sec}/s`,
    );
  for (const [k, v] of Object.entries(
    pipeline.outbox_oldest_unpublished_seconds_max,
  ))
    if (v > 5)
      observations.push(
        `${k} outbox fell behind: oldest unpublished event ${v}s old`,
      );
  for (const [k, v] of Object.entries(pipeline.consumer_lag_max))
    if (v > 100)
      observations.push(`consumer group ${k} lagged by up to ${v} events`);
  for (const [k, v] of Object.entries(pipeline.dlq_length_max))
    if (v > 0)
      observations.push(`dead-letter stream ${k}.dlq holds ${v} entries`);
  if (pipeline.oldest_overdue_order_seconds_max > 10)
    observations.push(
      `an unpaid order sat ${pipeline.oldest_overdue_order_seconds_max}s past its deadline (sweeper behind?)`,
    );
  for (const [k, v] of Object.entries(pipeline.event_loop_lag_p99_seconds_max))
    if (v > 0.2) observations.push(`${k} event loop blocked: p99 lag ${v}s`);
  if (top_error_logs[0]) {
    const g = top_error_logs[0];
    observations.push(
      `most frequent error/warn log: ${g.service} ${g.context ?? ""} "${g.message}" x${g.count} (${g.first} .. ${g.last})`,
    );
  }

  return {
    window: { start: start.toISOString(), end: end.toISOString() },
    service: o.service ?? "all",
    observations,
    error_ratio_peaks,
    targets_down,
    error_and_shed_counts,
    request_rate_drops,
    pipeline,
    top_error_logs,
    errors,
  };
}
