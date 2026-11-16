export const BREAKDOWN_VERSION = 1;

export const BREAKDOWN_SEGMENTS = [
  ["networkResidualMs", "network_residual_ms", "①＋⑨"],
  ["serverRequestMs", "server_request_ms", "②"],
  ["serverNavigationMs", "server_navigation_ms", "③"],
  ["serverCandidateInfoMs", "server_candidate_info_ms", "④"],
  ["serverUntilTargetCaptureMs", "server_until_target_capture_ms", "⑤"],
  ["serverCaptureMs", "server_capture_ms", "⑥"],
  ["serverCompressionMs", "server_compression_ms", "⑦"],
  ["serverPayloadMs", "server_payload_ms", "⑧"],
  ["clientJsonParseMs", "client_json_parse_ms", "⑩"],
  ["clientImagePrepareMs", "client_image_prepare_ms", "⑪"],
  ["clientLoadWaitMs", "client_load_wait_ms", "⑫"],
  ["clientCanvasMs", "client_canvas_ms", "⑬"],
] as const;

export function breakdownCsvColumn(column: string, mean = false): string {
  const segment = BREAKDOWN_SEGMENTS.find(([, name]) => name === column);
  return segment ? `${segment[2]}_${mean ? "mean_" : ""}${column}` : column;
}

export type SegmentKey = (typeof BREAKDOWN_SEGMENTS)[number][0];
export type SegmentValues = Record<SegmentKey, number | null>;
export type BreakdownStatus =
  | "complete"
  | "partial"
  | "invalid"
  | "not_measured";

export interface TrialBreakdown extends SegmentValues {
  firstImageKind: "lcp" | "viewport" | null;
  version: number;
  serverElapsedMs: number | null;
  clientElapsedMs: number | null;
  status: BreakdownStatus;
  error: string | null;
}

export const BREAKDOWN_COLUMNS = [
  ["firstImageKind", "first_image_kind"],
  ["version", "breakdown_version"],
  ...BREAKDOWN_SEGMENTS,
  ["serverElapsedMs", "server_elapsed_ms"],
  ["clientElapsedMs", "client_elapsed_ms"],
  ["status", "breakdown_status"],
  ["error", "breakdown_error"],
] as const;

export interface BreakdownSummary {
  completeCount: number;
  meanLcpMs: number | null;
  means: SegmentValues;
}

export interface ClientTiming {
  receiveMs: number;
  parseEndMs: number;
  srcStartMs: number;
  loadCallbackMs: number;
}

export interface ClientTimingReport {
  timingVersion?: number;
  clientTiming?: ClientTiming;
  timingError?: string;
}

export interface TimingEvent {
  source: "server" | "client";
  imageIndex: number;
  eventName: string;
  elapsedMs: number;
}

export function emptySegments(): SegmentValues {
  const values = {} as SegmentValues;
  for (const [key] of BREAKDOWN_SEGMENTS) values[key] = null;
  return values;
}

export function emptyBreakdown(
  status: BreakdownStatus = "not_measured",
  error: string | null = null,
): TrialBreakdown {
  return {
    ...emptySegments(),
    firstImageKind: null,
    version: BREAKDOWN_VERSION,
    serverElapsedMs: null,
    clientElapsedMs: null,
    status,
    error,
  };
}

// Bad optional timing data must not discard an otherwise valid LCP metric.
export function parseTimingReport(
  input: Record<string, unknown>,
): ClientTimingReport {
  if (
    input["timingVersion"] === undefined &&
    input["clientTiming"] === undefined
  )
    return {};
  if (input["timingVersion"] !== BREAKDOWN_VERSION)
    return { timingError: "unsupported_timing_version" };
  const raw = input["clientTiming"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { timingError: "invalid_client_timing" };
  const fields = raw as Record<string, unknown>;
  const timing = {} as ClientTiming;
  for (const key of [
    "receiveMs",
    "parseEndMs",
    "srcStartMs",
    "loadCallbackMs",
  ] as const) {
    const value = fields[key];
    if (typeof value !== "number" || !Number.isFinite(value))
      return { timingError: "invalid_client_timing" };
    timing[key] = value;
  }
  return { timingVersion: BREAKDOWN_VERSION, clientTiming: timing };
}

export function clientTimingEvents(
  imageIndex: number,
  firstImageMs: number,
  timing?: ClientTiming,
): TimingEvent[] {
  const events: TimingEvent[] = [
    { source: "client", imageIndex: 0, eventName: "trial_start", elapsedMs: 0 },
    {
      source: "client",
      imageIndex,
      eventName: "canvas_draw_end",
      elapsedMs: firstImageMs,
    },
  ];
  if (timing) {
    for (const [key, eventName] of [
      ["receiveMs", "image_received"],
      ["parseEndMs", "json_parse_end"],
      ["srcStartMs", "image_src_start"],
      ["loadCallbackMs", "image_load_callback"],
    ] as const) {
      events.push({
        source: "client",
        imageIndex,
        eventName,
        elapsedMs: timing[key],
      });
    }
  }
  return events;
}

export function calculateBreakdown(
  events: TimingEvent[],
  target: {
    started: boolean;
    firstImageIndex: number | null;
    firstImageMs: number | null;
    firstImageKind: TrialBreakdown["firstImageKind"];
    timingError?: string;
  },
): TrialBreakdown {
  if (!target.started)
    return emptyBreakdown("not_measured", "trial_not_started");
  const result = emptyBreakdown("partial");
  result.firstImageKind = target.firstImageKind;
  const lookup = new Map(
    events.map((event) => [
      `${event.source}:${event.imageIndex}:${event.eventName}`,
      event.elapsedMs,
    ]),
  );
  const get = (
    source: TimingEvent["source"],
    imageIndex: number | null,
    name: string,
  ): number | null =>
    imageIndex === null
      ? null
      : (lookup.get(`${source}:${imageIndex}:${name}`) ?? null);
  const server = [
    get("server", 0, "request_received"),
    get("server", 0, "navigation_start"),
    get("server", 0, "navigation_end"),
    get("server", 0, "candidates_ready"),
    ...["capture_start", "capture_end", "compression_end", "send_start"].map(
      (name) => get("server", target.firstImageIndex, name),
    ),
  ];
  const client = [
    get("client", 0, "trial_start"),
    ...[
      "image_received",
      "json_parse_end",
      "image_src_start",
      "image_load_callback",
      "canvas_draw_end",
    ].map((name) => get("client", target.firstImageIndex, name)),
  ];
  const difference = (
    end: number | null | undefined,
    start: number | null | undefined,
  ): number | null => (end == null || start == null ? null : end - start);
  const serverKeys: SegmentKey[] = [
    "serverRequestMs",
    "serverNavigationMs",
    "serverCandidateInfoMs",
    "serverUntilTargetCaptureMs",
    "serverCaptureMs",
    "serverCompressionMs",
    "serverPayloadMs",
  ];
  const clientKeys: SegmentKey[] = [
    "clientJsonParseMs",
    "clientImagePrepareMs",
    "clientLoadWaitMs",
    "clientCanvasMs",
  ];
  serverKeys.forEach((key, index) => {
    result[key] = difference(server[index + 1], server[index]);
  });
  clientKeys.forEach((key, index) => {
    result[key] = difference(client[index + 2], client[index + 1]);
  });
  result.serverElapsedMs = difference(server[7], server[0]);
  result.clientElapsedMs = difference(client[5], client[1]);
  if (
    target.firstImageMs !== null &&
    result.serverElapsedMs !== null &&
    result.clientElapsedMs !== null
  )
    result.networkResidualMs =
      target.firstImageMs - result.serverElapsedMs - result.clientElapsedMs;

  const ordered = (marks: (number | null)[]): boolean => {
    let previous = 0;
    for (const mark of marks) {
      if (mark === null) continue;
      if (!Number.isFinite(mark) || mark < previous) return false;
      previous = mark;
    }
    return true;
  };
  let error = target.timingError ?? null;
  if (!error && (!ordered(server) || !ordered(client)))
    error = "non_monotonic_marks";
  if (
    !error &&
    result.networkResidualMs !== null &&
    result.networkResidualMs < 0
  )
    error = "negative_network_residual";
  if (!error && client[5] !== null && client[5] !== target.firstImageMs)
    error = "inconsistent_first_image_time";
  if (error) {
    result.status = "invalid";
    result.error = error;
    return result;
  }
  if (target.firstImageIndex === null || target.firstImageMs === null)
    result.error = "missing_first_image";
  else if (
    server.some((mark) => mark === null) ||
    target.firstImageKind === null
  )
    result.error = "missing_server_marks";
  else if (client.some((mark) => mark === null))
    result.error = "missing_client_timing";
  else {
    const sum = (keys: SegmentKey[]): number =>
      keys.reduce((total, key) => total + result[key]!, 0);
    if (
      Math.abs(sum(serverKeys) - result.serverElapsedMs!) > 0.000001 ||
      Math.abs(sum(clientKeys) - result.clientElapsedMs!) > 0.000001
    ) {
      result.status = "invalid";
      result.error = "inconsistent_local_elapsed";
    } else result.status = "complete";
  }
  return result;
}
