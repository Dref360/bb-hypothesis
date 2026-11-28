import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract } from "./contract.ts";

export function createHostClient(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: hostContract });
}
export type HostClient = ReturnType<typeof createHostClient>;
