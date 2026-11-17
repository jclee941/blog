import ky from "ky";
import { z } from "zod";

export const GithubEnvironment = z.object({
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
});

export function github(repository: string, token: string) {
  const endpoint = (path: string) => `https://api.github.com/repos/${repository}/${path}`;
  const api = ky.create({
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    retry: 0,
    timeout: 30_000,
  });
  async function pages(
    path: string,
    params: Readonly<Record<string, string>> = {},
  ): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; ; page++) {
      const batch = z.array(z.unknown()).parse(
        await api
          .get(endpoint(path), {
            searchParams: { ...params, per_page: 100, page },
          })
          .json(),
      );
      all.push(...batch);
      if (batch.length < 100) return all;
    }
  }
  return { api, endpoint, pages } as const;
}
