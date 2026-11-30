// Dispatch help and version before loading the gateway or SDKs.
import { USAGE, commandHelp, helpRequested } from "./cli-help.ts";
const [cmd, ...args] = process.argv.slice(2);
if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log("Usage: carl <command>\n\nCommands:\n" + Object.entries(USAGE).map(([name, usage]) => `  carl ${name} ${usage}`).join("\n") + "\n\nUse carl <command> --help for command help.");
} else if (cmd && Object.hasOwn(USAGE, cmd) && helpRequested(cmd, args)) {
  console.log(commandHelp(cmd, args));
} else if (cmd === "--version" || cmd === "version") {
  const { COMMIT, VERSION } = await import("./version.ts");
  console.log(`${VERSION} (${COMMIT})`);
} else {
  await import("./cli-main.ts");
}
