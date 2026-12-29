import dns from "node:dns/promises"
import { createServer, request } from "node:http"
import { BlockList, connect, isIP, isIPv6, type AddressInfo, type Socket } from "node:net"
import os from "node:os"
import { pipeline } from "node:stream"

/**
 * The addresses a tool may open for a model (RANCH-144): http and https on
 * the public internet. Whoever talks to an agent chooses what it opens, and
 * from inside the pod an address can also mean the installation itself.
 *
 * Checking the address before the call is not enough: a page redirects, a
 * page in a browser loads others, a name resolves to something else a moment
 * later. So everything goes through one proxy on loopback, which resolves
 * the name itself and connects to the very address it has checked. `fetch`
 * and Chromium both take a proxy, which makes it the only door for both.
 *
 * shortcut: it dials directly, so an HTTPS_PROXY of the network is not used
 * by these tools, and a NAT64 address counts as inside; chain the proxy here,
 * or judge NAT64 by the IPv4 address in it, when an installation needs one.
 */

// One list each: a rule for IPv6 also matches IPv4, as ::ffff:0:0/96.
const internal4 = new BlockList()
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
  // Public by range, inside by use: the platform endpoint of Azure, the services of GKE.
  ["168.63.129.16", 32], ["34.118.224.0", 20],
] as const) internal4.addSubnet(net, prefix, "ipv4")
const internal6 = new BlockList()
for (const [net, prefix] of [
  // Everything but 2000::/3, which is the internet, and what is set apart inside it.
  ["::", 3], ["4000::", 2], ["8000::", 1],
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) internal6.addSubnet(net, prefix, "ipv6")

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 0 || (isIPv6(ip) ? internal6.check(ip, "ipv6") : internal4.check(ip, "ipv4"))) return false
  // This machine's own address leads past the firewall in front of it.
  return !Object.values(os.networkInterfaces()).flat().some((own) => own?.address === ip)
}

/**
 * Hosts inside the network that tools may open all the same. From the
 * environment and not from agent.config.json, which an agent can write.
 */
const isAllowedInside = (host: string) =>
  (process.env.TOOL_INTERNAL_HOSTS ?? "").toLowerCase().split(",").some((h) => h.trim() === host)

class NotPublicError extends Error {
  constructor(host: string) {
    super(`${host} is not a public address, so it cannot be opened`)
  }
}

/** Where `hostname` is, IPv4 first. Throws when any of it is inside. */
async function publicAddressesOf(hostname: string): Promise<string[]> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const found = await dns.lookup(host, { all: true, order: "ipv4first" })
    .catch((err) => { throw new Error(`${host} was not found: ${messageOf(err)}`) })
  if (!isAllowedInside(host) && !found.every((a) => isPublicAddress(a.address))) throw new NotPublicError(host)
  return found.map((a) => a.address)
}

/** `url` as it is to be opened. Throws in words for the model when it may not be. */
export async function checkPublicUrl(url: string): Promise<string> {
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
    throw new Error("Only a full address that starts with http:// or https:// can be opened")
  }
  await publicAddressesOf(parsed.hostname)
  return parsed.href
}

function dial(address: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port })
    const timer = setTimeout(() => socket.destroy(new Error("connection timed out")), 10_000)
    socket.once("connect", () => { clearTimeout(timer); resolve(socket) })
    // Stays on after the connection is made: a socket nobody listens to throws.
    socket.on("error", (err) => { clearTimeout(timer); reject(err) })
  })
}

async function open(hostname: string, port: number): Promise<Socket> {
  let last: unknown
  for (const address of await publicAddressesOf(hostname)) {
    try {
      return await dial(address, port)
    } catch (err) {
      last = err
    }
  }
  throw last
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

async function startProxy(): Promise<string> {
  const server = createServer(async (req, res) => {
    // Without a page of our own, so that a site that is down does not look like one that answered.
    const giveUp = () => res.socket?.destroy()
    let left = false
    res.on("close", () => { left = true })
    try {
      const url = new URL(req.url ?? "")
      if (url.protocol !== "http:") throw new NotPublicError(url.protocol)
      const socket = await open(url.hostname, Number(url.port || 80))
      if (left) return void socket.destroy()
      res.on("close", () => socket.destroy())
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.startsWith("proxy-")))
      const upstream = request(
        { method: req.method, path: url.pathname + url.search, headers: { ...headers, connection: "close" }, createConnection: () => socket },
        (answer) => {
          try {
            res.writeHead(answer.statusCode ?? 502, answer.headers)
          } catch {
            // A status or a header no server may send. Thrown from here it would end the process.
            return giveUp()
          }
          // Passes a broken answer on as a broken one; `pipe` would leave the reader waiting.
          pipeline(answer, res, () => {})
        },
      )
      // Once the answer has begun this is about bytes after its end.
      upstream.on("error", () => { if (!res.headersSent) giveUp() })
      req.pipe(upstream)
    } catch (err) {
      if (!(err instanceof NotPublicError)) return giveUp()
      res.writeHead(403, { "content-type": "text/plain" })
      res.end(err.message)
    }
  })
  server.on("connect", async (req, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy())
    try {
      const url = new URL(`http://${req.url}`)
      // The target always names its port; the parser drops it when it is 80.
      const socket = await open(url.hostname, Number(url.port || 80))
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (head.length) socket.write(head)
      socket.pipe(client)
      client.pipe(socket)
      // Not destroy: the end of a large answer may still be on its way to the client.
      socket.on("close", () => client.end())
      client.on("close", () => socket.destroy())
    } catch (err) {
      // The reason goes into the status line, the one part of a refused tunnel its caller shows.
      client.end(`HTTP/1.1 ${err instanceof NotPublicError ? 403 : 502} ${messageOf(err).replace(/[^ -~]/g, " ")}\r\ncontent-length: 0\r\n\r\n`)
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  server.unref()
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

let proxy: Promise<string> | undefined
const proxyUrl = () => (proxy ??= startProxy())

/** `fetch` for an address a model gave: only public ones, redirects included. */
export async function publicFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const address = await checkPublicUrl(url)
  const through = await proxyUrl()
  // The host that was checked is the host that is asked for, on a shared address too.
  const headers = new Headers(init.headers)
  headers.delete("host")
  // Bun lets NO_PROXY win over `proxy`. It reads it while fetch is called, not later.
  const { NO_PROXY, no_proxy } = process.env
  process.env.NO_PROXY = process.env.no_proxy = ""
  try {
    return fetch(address, { ...init, headers, proxy: through })
  } finally {
    for (const [name, value] of Object.entries({ NO_PROXY, no_proxy })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

/** Launch arguments that keep Chromium to the proxy. */
export async function publicBrowserArgs(): Promise<string[]> {
  return [
    `--proxy-server=${await proxyUrl()}`,
    // Loopback stays off a proxy unless told otherwise.
    "--proxy-bypass-list=<-loopback>",
    // WebRTC sends UDP past a proxy. Chromium knows the first name, its headless shell the second.
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ]
}
