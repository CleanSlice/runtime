import dns from "node:dns/promises"
import { BlockList, connect, createServer, isIP, isIPv6, type AddressInfo, type Socket } from "node:net"
import os from "node:os"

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

/** What a connection asks for: the first line, the other headers as they came, and what followed them. */
interface IRequestHead {
  method: string
  target: string
  headers: string[]
  rest: Buffer
}

function readHead(client: Socket): Promise<IRequestHead> {
  return new Promise((resolve) => {
    let got = Buffer.alloc(0)
    client.on("data", function read(chunk: Buffer) {
      got = Buffer.concat([got, chunk])
      const end = got.indexOf("\r\n\r\n")
      if (end < 0) return void (got.length > 256 * 1024 && client.destroy())
      client.off("data", read)
      client.pause()
      const [line = "", ...headers] = got.toString("latin1", 0, end).split("\r\n")
      const [method = "", target = ""] = line.split(" ")
      resolve({ method, target, headers, rest: got.subarray(end + 4) })
    })
  })
}

/** How many bytes of a body belong to this request. A chunked body does not say. */
function bodyLength(headers: string[]): number {
  if (headers.some((h) => /^transfer-encoding:/i.test(h))) return Infinity
  return Number(headers.find((h) => /^content-length:/i.test(h))?.split(":")[1] ?? 0)
}

/**
 * One request of one connection. The proxy reads its head, checks where it
 * goes and passes everything after that on as it comes: what a server
 * answers is for `fetch` and the browser to make sense of, as it would be
 * without a proxy.
 */
async function serve(client: Socket): Promise<void> {
  let server: Socket | undefined
  client.on("error", () => client.destroy())
  client.on("close", () => {
    if (!server || server.destroyed) return
    // What the client sent last may still wait for a slow server: it is written out first, for as long as a stalled one is given.
    const to = server
    const late = setTimeout(() => to.destroy(), 30_000)
    to.on("close", () => clearTimeout(late))
    to.end(() => to.destroy())
  })
  const { method, target, headers, rest } = await readHead(client)
  const tunnel = method === "CONNECT"
  try {
    const url = new URL(tunnel ? `http://${target}` : target)
    if (url.protocol !== "http:") throw new NotPublicError(url.protocol)
    // The target of a tunnel always names its port; the parser drops it when it is 80.
    server = await open(url.hostname, Number(url.port || 80))
    if (client.destroyed) return void server.destroy()
    if (tunnel) client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    else {
      const passed = headers.filter((h) => !/^(proxy-[^:]*|connection|keep-alive):/i.test(h))
      // As it was written: the parser drops the ? of an empty query.
      const path = target.replace(/^http:\/\/[^/]*/i, "") || "/"
      server.write([`${method} ${path} HTTP/1.1`, ...passed, "connection: close", "", ""].join("\r\n"), "latin1")
    }
  } catch (err) {
    const why = messageOf(err).replace(/[^ -~]/g, " ")
    // The reason of a refused tunnel is read off its status line. A site that is down gets no page from us: it would look like one that answered.
    if (tunnel) client.end(`HTTP/1.1 ${err instanceof NotPublicError ? 403 : 502} ${why}\r\ncontent-length: 0\r\n\r\n`)
    else if (err instanceof NotPublicError) client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\ncontent-length: ${why.length}\r\n\r\n${why}`)
    else client.destroy()
    return void client.resume()
  }
  const to = server
  let left = tunnel ? Infinity : bodyLength(headers)
  let stalled: ReturnType<typeof setTimeout> | undefined
  const pass = (chunk: Buffer) => {
    // A second request on this connection may be for another host, and this one is connected already.
    if ((left -= chunk.length) < 0) client.destroy()
    // To a server that is gone nothing is written, but the client is read to its end.
    else if (!to.destroyed && !to.write(chunk)) {
      client.pause()
      // A paused client is not seen leaving, and a server that never reads would keep both sockets.
      clearTimeout(stalled)
      stalled = setTimeout(() => to.destroy(), 30_000)
    }
  }
  client.on("data", pass)
  to.on("drain", () => { clearTimeout(stalled); client.resume() })
  to.pipe(client)
  // Not destroy: the end of a large answer may still be on its way. And read on, or the client's end is never seen.
  to.on("close", () => { clearTimeout(stalled); client.end(); client.resume() })
  if (rest.length) pass(rest)
  client.resume()
}

async function startProxy(): Promise<string> {
  const server = createServer((client) => void serve(client))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  server.unref()
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

let proxy: Promise<string> | undefined
const proxyUrl = () => (proxy ??= startProxy().catch((err) => { proxy = undefined; throw err }))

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
    // Bun would send the next request, to another host, over the same connection.
    return fetch(address, { ...init, headers, proxy: through, keepalive: false })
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
