import { CommandSchema, failureCode, run } from "./worker";
import { settings } from "./config";

try {
  const forceNew = process.argv.includes("--force-new");
  const args = process.argv.filter((arg) => arg !== "--force-new");
  const command = CommandSchema.parse(args[2]);
  const articleId = args[3];
  // migrate-existing <article-id> <wordpress-slug>; other commands take an operator job key.
  // daily <ignored> <key> [--force-new]: --force-new writes a new post although today's is used.
  const extra = args[4];
  if (forceNew && (command !== "daily" || !extra)) {
    throw new TypeError("--force-new needs 'daily <ignored> <operator-key>'");
  }
  if ((command === "publish" || command === "refresh") && !articleId) {
    throw new TypeError("Article ID required");
  }
  const result = await run(
    {
      command,
      ...(articleId ? { articleId } : {}),
      ...(extra ? (command === "migrate-existing" ? { slug: extra } : { key: extra }) : {}),
      ...(forceNew ? { forceNew } : {}),
    },
    settings(),
  );
  console.log(JSON.stringify({ status: "succeeded", command, result }));
} catch (error) {
  console.error(JSON.stringify({ status: "failed", code: failureCode(error) }));
  process.exitCode = 1;
}
