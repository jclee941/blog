import { CommandSchema, failureCode, run } from "./worker";
import { settings } from "./config";

try {
  const command = CommandSchema.parse(process.argv[2]);
  const articleId = process.argv[3];
  // migrate-existing <article-id> <wordpress-slug>; other commands take an operator job key.
  const extra = process.argv[4];
  if ((command === "publish" || command === "refresh") && !articleId) {
    throw new TypeError("Article ID required");
  }
  const result = await run(
    {
      command,
      ...(articleId ? { articleId } : {}),
      ...(extra ? (command === "migrate-existing" ? { slug: extra } : { key: extra }) : {}),
    },
    settings(),
  );
  console.log(JSON.stringify({ status: "succeeded", command, result }));
} catch (error) {
  console.error(JSON.stringify({ status: "failed", code: failureCode(error) }));
  process.exitCode = 1;
}
