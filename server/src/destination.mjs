/** ループバックか、所有者が指定した単一の Tailscale Serve 名に限定する。
 * @param {number} port
 * @param {string} [remote]
 */
export function destination(port, remote = undefined) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_PORT');
  if (remote === undefined) return 'http://127.0.0.1:' + port;
  if (!/^https:\/\/[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net$/.test(remote)) throw new Error('INVALID_PROXY');
  return remote;
}
