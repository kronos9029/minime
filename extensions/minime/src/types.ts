import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

export type MinimeModuleContext = {
  api: OpenClawPluginApi;
  logger: OpenClawPluginApi["logger"];
  runtime: OpenClawPluginApi["runtime"];
};

export type MinimeLifecycleModule = {
  id: string;
  init: () => void | Promise<void>;
};
