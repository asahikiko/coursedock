import type { Connector } from './types.ts';
export type { Connector, ConnectorAccount, ConnectorStatus, TurnContribution } from './types.ts';

/** The connectors registered on this server, in display order. */
export class ConnectorRegistry {
  private byId = new Map<string, Connector>();
  register(c: Connector) { this.byId.set(c.id, c); return this; }
  get(id: string) { return this.byId.get(id) ?? null; }
  list() { return [...this.byId.values()]; }
}
