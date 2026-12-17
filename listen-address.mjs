// Where each service's entry point listens (ops I-3618). PORT picks the port. LISTEN_HOST, when set, picks the
// interface: a local run sets 127.0.0.1 so nothing on the LAN or tailnet reaches it. Unset, the server listens on
// every interface, as Cloud Run needs. The name is not HOST: zsh sets HOST to the machine's name.

export const DEFAULT_PORT = 3002;

/**
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ port: number|string, host: string|undefined }}
 */
export function listenAddress(env = process.env) {
  return { port: env.PORT || DEFAULT_PORT, host: env.LISTEN_HOST || undefined };
}

/**
 * The arguments for server.listen() before its callback: a missing host leaves Node's default, every interface.
 * @param {{ port: number|string, host?: string }} address
 * @returns {Array<number|string>}
 */
export function listenArgs({ port, host }) {
  return host === undefined ? [port] : [port, host];
}
