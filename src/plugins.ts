// Optional gateway plugins, chosen by config.
import type { CarlConfig } from "./config.ts";
import type { GatewayPlugin } from "./gateway.ts";

/** `secondary`: an extra agent hosted by another agent's gateway. The process updates as one, so only the first agent runs the update plugin. */
export async function loadPlugins(cfg: CarlConfig, opts: { secondary?: boolean } = {}): Promise<GatewayPlugin[]> {
  const plugins: GatewayPlugin[] = [];
  if (!opts.secondary) {
    const { UpdatePlugin } = await import("./update.ts");
    plugins.push(new UpdatePlugin());
  }
  if (cfg.ultraterm) {
    const { UltraTermCompat } = await import("./compat/ultraterm.ts");
    plugins.push(new UltraTermCompat(cfg.ultraterm));
  }
  return plugins;
}
