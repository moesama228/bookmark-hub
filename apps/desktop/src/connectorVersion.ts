import { version } from "../../../package.json";
import type { Client } from "../../../packages/protocol";

export const expectedVersion = version;

export function mismatches(clients: Client[]) {
  // Disconnected clients have no live version. Never label them outdated.
  return clients.filter((c) => c.online && c.connectorVersion !== version);
}

export function describeVersion(c: Client) {
  return c.name + " " + (c.connectorVersion || "（版本未知）");
}
