// Runs one command through sh() from a parent process whose environment the caller chose and
// prints the Result as JSON: sh.test.ts plays a hostile developer machine with it.
//   bun sh-relay.ts <cwd> <command> [args...]
import { sh } from "./sh";

const [cwd = ".", ...cmd] = process.argv.slice(2);
console.log(JSON.stringify(await sh(cmd, { cwd })));
