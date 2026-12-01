type Row = Readonly<Record<string, unknown>>;
type Answer = string | number;

const COMPARISONS: Readonly<Record<string, (cell: string, value: string) => boolean>> = {
  EQ: (cell, value) => cell === value,
  GTE: (cell, value) => cell >= value,
  GT: (cell, value) => cell > value,
  LTE: (cell, value) => cell <= value,
  LT: (cell, value) => cell < value,
};
const text = (cell: unknown) =>
  typeof cell === "string" ? cell : typeof cell === "number" ? String(cell) : "";

/**
 * data.go.kr as the worker reaches it: odcloud tables under /api (key in the Authorization header,
 * cond[FIELD::OPERATOR] filters, pages) and gateway documents by path (key in the query).
 */
export function openDataFixture(key: string) {
  const state = {
    // Rows per odcloud operation, named by the last path segment.
    tables: {} as Record<string, readonly Row[]>,
    matchCounts: {} as Record<string, readonly number[]>,
    // apis.data.go.kr path -> XML document or HTTP status. An array answers one request per entry
    // and keeps answering with its last.
    documents: {} as Record<string, Answer | Answer[]>,
    // Requests received per gateway document path.
    requests: {} as Record<string, number>,
  };
  return {
    state,
    handle(req: Request): Response | null {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/")) {
        if (req.headers.get("authorization") !== `Infuser ${key}`) {
          return Response.json(
            { code: -401, msg: "유효하지 않은 인증키 입니다." },
            { status: 401 },
          );
        }
        const operation = url.pathname.split("/").at(-1) ?? "";
        const rows = (state.tables[operation] ?? []).filter((row) =>
          [...url.searchParams].every(([name, value]) => {
            const condition = /^cond\[(?<field>\w+)::(?<operator>\w+)\]$/.exec(name)?.groups;
            if (!condition) return true;
            const compare = COMPARISONS[condition["operator"] ?? ""];
            return compare?.(text(row[condition["field"] ?? ""]), value) ?? false;
          }),
        );
        const perPage = Number(url.searchParams.get("perPage") ?? 10);
        const page = Number(url.searchParams.get("page") ?? 1);
        const data = rows.slice((page - 1) * perPage, page * perPage);
        return Response.json({
          currentCount: data.length,
          data,
          matchCount: state.matchCounts[operation]?.[page - 1] ?? rows.length,
          page,
          perPage,
          totalCount: rows.length,
        });
      }
      const answers = state.documents[url.pathname];
      if (answers === undefined) return null;
      state.requests[url.pathname] = (state.requests[url.pathname] ?? 0) + 1;
      const document = Array.isArray(answers)
        ? ((answers.length > 1 ? answers.shift() : answers[0]) ?? 503)
        : answers;
      if (typeof document === "number") return new Response("unavailable", { status: document });
      if (url.searchParams.get("serviceKey") !== key) {
        return new Response("SERVICE_KEY_IS_NOT_REGISTERED_ERROR", { status: 403 });
      }
      return new Response(document, { headers: { "content-type": "text/xml; charset=utf-8" } });
    },
  };
}
