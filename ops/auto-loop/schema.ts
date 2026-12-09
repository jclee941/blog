import { z } from "zod";

export const EXPECTED_STATEFULSETS = [
  "blog-cloudflared",
  "blog-db",
  "blog-runner",
  "blog-wordpress",
] as const;

export const MetricKeySchema = z.enum([
  "cron.feedsStaleCount",
  "cron.feedsFailedCount",
  "cron.opendataFailedCount",
  "http.publicOkRatio",
  "http.maxLatencyMs",
  "http.origin5xx30m",
  "http.blockedPhp403Ratio",
  "traffic.ga4TotalSessions7d",
  "traffic.ga4HumanSessions7d",
  "traffic.ga4BotSessions7d",
  "search.impressions7d",
  "search.clicks7d",
  "search.indexedSampleCount",
  "search.fixedIndexedCount",
  "search.toolClicks28d",
]);
export type MetricKey = z.infer<typeof MetricKeySchema>;

export const FULL_ONLY_METRICS: ReadonlySet<MetricKey> = new Set([
  "traffic.ga4TotalSessions7d",
  "traffic.ga4HumanSessions7d",
  "traffic.ga4BotSessions7d",
  "search.impressions7d",
  "search.clicks7d",
  "search.indexedSampleCount",
  "search.fixedIndexedCount",
  "search.toolClicks28d",
]);

export const ArgoHealthSchema = z.enum([
  "Healthy",
  "Progressing",
  "Degraded",
  "Suspended",
  "Missing",
  "Unknown",
]);
export type ArgoHealth = z.infer<typeof ArgoHealthSchema>;

export const CronMetricsSchema = z
  .strictObject({
    dailyLatestFailed: z.boolean(),
    digestLatestFailed: z.boolean(),
    feedsLatestFailed: z.boolean(),
    opendataLatestFailed: z.boolean(),
    feedsJobName: z.string().min(1).max(120).nullable().optional(),
    feedsStaleCount: z.number().int().nonnegative().nullable(),
    feedsFailedCount: z.number().int().nonnegative().nullable(),
    opendataFailedCount: z.number().int().nonnegative().nullable(),
  })
  .readonly();

export const ClusterMetricsSchema = z
  .strictObject({
    argoRevision: z.string(),
    argoSynced: z.boolean(),
    argoHealth: ArgoHealthSchema,
    argoOperationPhase: z.string().min(1).max(40).nullable().optional(),
    argoOperationStartedAt: z.string().min(1).max(40).nullable().optional(),
    argoOperationFinishedAt: z.string().min(1).max(40).nullable().optional(),
    argoOperationFinishedAgeSeconds: z.number().int().nonnegative().nullable().optional(),
    statefulSetUpdating: z.boolean().optional(),
    appImageTag: z.string(),
    alwaysOnPodsReady: z.number().int().nonnegative(),
    alwaysOnPodsExpected: z.number().int().positive(),
    missingWorkloads: z.array(z.string()).readonly(),
    podRestartsByName: z.record(z.string(), z.number().int().nonnegative()),
    wordpressPodUid: z.string(),
    wordpressPodCreatedAt: z.string().min(1).max(40).nullable().optional(),
    wordpressPodAgeSeconds: z.number().int().nonnegative().nullable().optional(),
    origin5xx30m: z.number().int().nonnegative().nullable(),
    cron: CronMetricsSchema,
    logErrors: z.array(z.string()).readonly().optional(),
  })
  .readonly();
export type ClusterMetrics = z.infer<typeof ClusterMetricsSchema>;

export const HttpMetricsSchema = z
  .strictObject({
    publicOkRatio: z.number().min(0).max(1),
    maxLatencyMs: z.number().nonnegative(),
    blockedPhp403Ratio: z.number().min(0).max(1),
    publicPathStatuses: z.record(z.string(), z.number().int().nullable()),
    blockedPhpStatuses: z.record(z.string(), z.number().int().nullable()),
  })
  .readonly();

export const TrafficMetricsSchema = z
  .strictObject({
    ga4TotalSessions7d: z.number().int().nonnegative().nullable(),
    ga4HumanSessions7d: z.number().int().nonnegative().nullable(),
    ga4BotSessions7d: z.number().int().nonnegative().nullable(),
  })
  .readonly();

export const SearchMetricsSchema = z
  .strictObject({
    finalDay: z.string().nullable(),
    impressions7d: z.number().int().nonnegative().nullable(),
    clicks7d: z.number().int().nonnegative().nullable(),
    indexedSampleCount: z.number().int().nonnegative().nullable(),
    indexedSampleChecked: z.number().int().nonnegative().nullable(),
    fixedIndexedCount: z.number().int().nonnegative().nullable(),
    fixedTotalCount: z.number().int().nonnegative().nullable(),
    toolClicks28d: z.number().int().nonnegative().nullable(),
  })
  .readonly();

export const AdSenseMetricsSchema = z
  .strictObject({
    accountState: z.string().min(1).nullable(),
    siteState: z.string().min(1).nullable(),
    onboardingAlertActive: z.boolean().nullable(),
  })
  .readonly();

export const MetricSnapshotSchema = z
  .strictObject({
    capturedAt: z.iso.datetime(),
    mode: z.enum(["fast", "full"]),
    gitSha: z.string().min(1),
    probeErrors: z.array(z.string()).readonly(),
    sitekitErrors: z.array(z.string().min(1).max(200)).readonly().optional(),
    cluster: ClusterMetricsSchema.nullable(),
    http: HttpMetricsSchema,
    traffic: TrafficMetricsSchema.optional(),
    search: SearchMetricsSchema.optional(),
    adsense: AdSenseMetricsSchema.optional(),
  })
  .readonly();
export type MetricSnapshot = z.infer<typeof MetricSnapshotSchema>;

export const TargetCriterionSchema = z
  .strictObject({
    metric: MetricKeySchema,
    direction: z.enum(["up", "down", "eq"]),
    targetValue: z.number().optional(),
    minDelta: z.number().nonnegative().optional(),
    regressionTolerance: z.number().nonnegative().optional(),
  })
  .readonly();
export type TargetCriterion = z.infer<typeof TargetCriterionSchema>;

export const ReviewVerdictSchema = z
  .strictObject({
    reviewer: z.string().min(1).max(80),
    role: z.enum(["review", "qa"]),
    verdict: z.enum(["approve", "request-changes", "comment"]),
    findings: z.number().int().nonnegative(),
    resolved: z.boolean(),
  })
  .readonly();
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const ExperimentStatusSchema = z.enum([
  "proposed",
  "deployed",
  "verified",
  "rollback_required",
  "rolled_back",
  "inconclusive",
  "rejected",
]);
export type ExperimentStatus = z.infer<typeof ExperimentStatusSchema>;

export const ExperimentIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/);

export const ExperimentRecordSchema = z
  .strictObject({
    id: ExperimentIdSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    status: ExperimentStatusSchema,
    hypothesis: z.string().min(5).max(500),
    criteria: z.array(TargetCriterionSchema).min(1).readonly(),
    prNumber: z.number().int().positive().optional(),
    mergeCommitSha: z.string().min(7).max(64).optional(),
    expectedArgoRevision: z.string().min(7).max(64).optional(),
    revertPrNumber: z.number().int().positive().optional(),
    reviews: z.array(ReviewVerdictSchema).readonly(),
    baseline: MetricSnapshotSchema,
    post: MetricSnapshotSchema.optional(),
    verdictReasons: z.array(z.string()).readonly(),
    lesson: z.string().max(1000).optional(),
    antiPattern: z.boolean().optional(),
  })
  .readonly();
export type ExperimentRecord = z.infer<typeof ExperimentRecordSchema>;

export const AnomalySeveritySchema = z.enum(["critical", "warning"]);
export type AnomalySeverity = z.infer<typeof AnomalySeveritySchema>;

export const AnomalySchema = z
  .strictObject({
    key: z.string().regex(/^[a-z0-9][a-z0-9:_-]{1,79}$/),
    severity: AnomalySeveritySchema,
    summary: z.string().min(1).max(200),
    evidence: z.string().min(1).max(400),
    observationId: z.string().min(1).max(120).optional(),
    duringRollout: z.boolean().optional(),
    rolloutId: z.string().min(1).max(120).optional(),
  })
  .readonly();
export type Anomaly = z.infer<typeof AnomalySchema>;

export const IncidentEntrySchema = z
  .strictObject({
    key: z.string().min(1),
    severity: AnomalySeveritySchema,
    summary: z.string().min(1),
    evidence: z.string(),
    firstSeenAt: z.number().int().nonnegative(),
    lastSeenAt: z.number().int().nonnegative(),
    lastNotifiedAt: z.number().int().nonnegative().nullable(),
    lastNotifiedSeverity: AnomalySeveritySchema.nullable().optional(),
    resolvedAt: z.number().int().nonnegative().nullable(),
    count: z.number().int().positive(),
    consecutive: z.number().int().nonnegative().optional(),
    streakStartedAt: z.number().int().nonnegative().optional(),
    rolloutId: z.string().min(1).max(120).nullable().optional(),
    recentObservationIds: z.array(z.string().min(1).max(120)).max(10).readonly().optional(),
  })
  .readonly();
export type IncidentEntry = z.infer<typeof IncidentEntrySchema>;

export const IncidentStateSchema = z
  .strictObject({
    entries: z.record(z.string(), IncidentEntrySchema),
  })
  .readonly();
export type IncidentState = z.infer<typeof IncidentStateSchema>;

export const WebhookPayloadSchema = z
  .strictObject({
    event: z.literal("blog.incident"),
    triggeredAt: z.iso.datetime(),
    incidentKey: z.string().min(1),
    severity: AnomalySeveritySchema,
    anomalies: z.array(AnomalySchema).min(1).readonly(),
    snapshot: MetricSnapshotSchema,
  })
  .readonly();
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;
