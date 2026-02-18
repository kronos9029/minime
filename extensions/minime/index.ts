import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { bootstrapMinime } from "./src/bootstrap.js";

const plugin = {
  id: "minime",
  name: "Mini-Me",
  description: "Mini-Me productivity assistant plugin scaffold",
  configSchema: emptyPluginConfigSchema(),
  async register(api: OpenClawPluginApi) {
    await bootstrapMinime(api);
  },
};

export default plugin;
