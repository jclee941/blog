import { z } from "zod";
import type { BlogStore, Lease } from "../src/core";
import type { Settings } from "./config";
import { request, WorkerError } from "./http";

const TokenSchema = z.object({ access_token: z.string().min(1) });
const SearchSchema = z.object({
  rows: z
    .array(
      z.object({
        keys: z.tuple([z.string(), z.string()]),
        clicks: z.number().finite(),
        impressions: z.number().finite(),
        ctr: z.number().finite(),
        position: z.number().finite(),
      }),
    )
    .default([]),
});
const AdsSchema = z.object({
  headers: z.array(
    z.object({
      name: z.string(),
      type: z.enum([
        "DIMENSION",
        "METRIC_TALLY",
        "METRIC_RATIO",
        "METRIC_CURRENCY",
        "METRIC_MILLISECONDS",
        "METRIC_DECIMAL",
      ]),
      currencyCode: z.string().optional(),
    }),
  ),
  rows: z.array(z.object({ cells: z.array(z.object({ value: z.string() })) })).default([]),
});
export async function ingestReports(
  context: { readonly store: BlogStore; readonly lease: Lease },
  env: Settings,
  signal: AbortSignal,
) {
  const { store, lease } = context;
  const checkedAt = new Date().toISOString();
  const providers = ["search-console", "adsense"] as const;
  const consent = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN;
  const end = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const start = new Date(Date.now() - 9 * 86400000).toISOString().slice(0, 10);
  const policy = { timeout: env.HTTP_TIMEOUT_MS, maxBytes: 500000, signal };
  let token: string | undefined;
  for (const provider of providers) {
    const property =
      provider === "search-console" ? env.SEARCH_CONSOLE_SITE_URL : env.ADSENSE_ACCOUNT_ID;
    if (provider === "adsense" && env.ADSENSE_ENABLED === "false") {
      store.content.saveIntegration(lease, {
        provider,
        status: "disabled",
        checkedAt,
        detail: "AdSense reporting explicitly disabled",
      });
      continue;
    }
    if (!consent || !property) {
      store.content.saveIntegration(lease, {
        provider,
        status: "not-configured",
        checkedAt,
        detail: "OAuth consent credentials and verified property are required",
      });
      continue;
    }
    try {
      if (!token) {
        token = TokenSchema.parse(
          JSON.parse(
            await request(env.GOOGLE_TOKEN_URL, policy, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                client_id: env.GOOGLE_CLIENT_ID ?? "",
                client_secret: env.GOOGLE_CLIENT_SECRET ?? "",
                refresh_token: env.GOOGLE_REFRESH_TOKEN ?? "",
                grant_type: "refresh_token",
              }).toString(),
            }),
          ),
        ).access_token;
      }
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      switch (provider) {
        case "search-console": {
          let offset = 0;
          while (true) {
            const response = SearchSchema.parse(
              JSON.parse(
                await request(
                  `${env.GOOGLE_SEARCH_BASE_URL}/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
                  policy,
                  {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                      startDate: start,
                      endDate: end,
                      dimensions: ["date", "page"],
                      rowLimit: 2500,
                      startRow: offset,
                    }),
                  },
                ),
              ),
            );
            for (const row of response.rows)
              store.content.saveReport(lease, {
                provider,
                periodStart: start,
                periodEnd: end,
                fetchedAt: checkedAt,
                dimensions: { date: row.keys[0], page: row.keys[1] },
                metrics: {
                  clicks: row.clicks,
                  impressions: row.impressions,
                  ctr: row.ctr,
                  position: row.position,
                },
              });
            if (response.rows.length < 2500) break;
            offset += 2500;
            if (offset >= 25000) throw new WorkerError("search-report-row-limit");
          }
          break;
        }
        case "adsense": {
          const query = new URLSearchParams({
            dateRange: "CUSTOM",
            "startDate.year": start.slice(0, 4),
            "startDate.month": String(Number(start.slice(5, 7))),
            "startDate.day": String(Number(start.slice(8, 10))),
            "endDate.year": end.slice(0, 4),
            "endDate.month": String(Number(end.slice(5, 7))),
            "endDate.day": String(Number(end.slice(8, 10))),
            dimensions: "DATE",
          });
          for (const metric of ["ESTIMATED_EARNINGS", "IMPRESSIONS", "CLICKS"])
            query.append("metrics", metric);
          const report = AdsSchema.parse(
            JSON.parse(
              await request(
                `${env.GOOGLE_ADSENSE_BASE_URL}/${property}/reports:generate?${query}`,
                policy,
                { headers },
              ),
            ),
          );
          for (const row of report.rows) {
            if (row.cells.length !== report.headers.length)
              throw new WorkerError("ads-report-columns");
            const dimensions: Record<string, string> = {};
            const metrics: Record<string, number> = {};
            report.headers.forEach((header, i) => {
              const cell = row.cells[i];
              if (!cell) throw new WorkerError("ads-report-columns");
              if (header.currencyCode)
                dimensions[`${header.name}_CURRENCY_CODE`] = header.currencyCode;
              if (header.type === "DIMENSION") dimensions[header.name] = cell.value;
              else {
                if (!cell.value.trim() || !Number.isFinite(Number(cell.value)))
                  throw new WorkerError("ads-report-number");
                metrics[header.name] = Number(cell.value);
              }
            });
            store.content.saveReport(lease, {
              provider,
              periodStart: start,
              periodEnd: end,
              fetchedAt: checkedAt,
              dimensions,
              metrics,
            });
          }
          break;
        }
        default:
          return assertNever(provider);
      }
      store.content.saveIntegration(lease, {
        provider,
        status: "ready",
        checkedAt,
        detail: "Configured API report fetched; dimensions preserved without attribution",
      });
    } catch (error) {
      store.content.saveIntegration(lease, {
        provider,
        status: "failed",
        checkedAt,
        detail: error instanceof WorkerError ? error.code : "invalid-google-response",
      });
      throw error;
    }
  }
  return "integration-status-recorded";
}
function assertNever(provider: never): never {
  throw new WorkerError(`unsupported-report-provider-${String(provider)}`);
}
