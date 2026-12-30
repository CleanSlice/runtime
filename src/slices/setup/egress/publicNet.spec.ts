import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test"
import dns from "node:dns/promises"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import os from "node:os"
import { gzipSync } from "node:zlib"
import { checkPublicUrl, isPublicAddress, publicBrowserArgs, publicFetch } from "./publicNet"

/**
 * What a tool may open for a model (RANCH-144): public http and https
 * addresses. The servers here are all on loopback, so `localhost` is put on
 * the operator's list to stand for the internet and `127.0.0.1` stays inside.
 */
let hits = 0
const inside = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits++; return new Response("INSIDE") } })
const INSIDE = `http://127.0.0.1:${inside.port}`
const outside = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === "/to-inside") return Response.redirect(`${INSIDE}/`, 302)
    if (path === "/to-file") return new Response(null, { status: 302, headers: { location: "file:///etc/hosts" } })
    if (path === "/gzip") return new Response(gzipSync("packed"), { headers: { "content-encoding": "gzip" } })
    if (path === "/big") return new Response("x".repeat(3_000_000))
    if (path === "/cookies") return new Response("ok", { headers: [["set-cookie", "a=1"], ["set-cookie", "b=2"]] })
    return Response.json({
      method: req.method, path: req.url.slice(new URL(req.url).origin.length), body: await req.text(),
      auth: req.headers.get("authorization"), host: req.headers.get("host"), proxy: req.headers.get("proxy-connection"),
    })
  },
})
const OUTSIDE = `http://localhost:${outside.port}`

beforeAll(() => { process.env.TOOL_INTERNAL_HOSTS = "wiki.corp.example, LOCALHOST" })
afterAll(() => { delete process.env.TOOL_INTERNAL_HOSTS; inside.stop(true); outside.stop(true) })
afterEach(() => { hits = 0; mock.restore() })

describe("isPublicAddress", () => {
  test("an address of the pod, of the cluster or of a private network is not public", () => {
    for (const ip of [
      "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255",
      "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::7f00:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:a00:1", "::ffff:0:7f00:1", "64:ff9b::a00:1", "2002:a00:1::", "2001::1", "2001:db8::1", "4000::1",
      "168.63.129.16", "34.118.224.1", "192.0.2.1", "203.0.113.1", "not an address",
    ]) expect([ip, isPublicAddress(ip)]).toEqual([ip, false])
  })

  test("an address of the internet is", () => {
    for (const ip of ["1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "2606:4700::1111", "2001:4860:4860::8888", "2a00:1450::1"]) {
      expect([ip, isPublicAddress(ip)]).toEqual([ip, true])
    }
  })
})

test("an address of this very machine is not public, whatever its range", async () => {
  spyOn(os, "networkInterfaces").mockReturnValue({ eth0: [{ address: "5.6.7.8" }] } as never)
  expect(isPublicAddress("5.6.7.8")).toBe(false)
})

describe("checkPublicUrl", () => {
  test("only http and https are addresses to open", async () => {
    for (const url of [
      "file:///etc/hosts", "FILE:///etc/hosts", "s3://bucket/key", "ftp://example.com/", "data:text/html,x", "blob:x", "about:blank",
      "chrome://version", "view-source:file:///etc/hosts", "javascript:1", "/etc/hosts", "example.com", "--help", "",
    ]) await expect(checkPublicUrl(url)).rejects.toThrow("http:// or https://")
  })

  test("no way of writing an inside address gets by", async () => {
    for (const host of ["127.0.0.1", "127.1", "2130706433", "0x7f000001", "0", "[::1]", "[::ffff:7f00:1]", "169.254.169.254", "10.0.0.1"]) {
      await expect(checkPublicUrl(`http://${host}/`)).rejects.toThrow("not a public address")
    }
  })

  test("a name is judged by what it resolves to, and one inside address is enough", async () => {
    const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "1.1.1.1", family: 4 }, { address: "10.0.0.7", family: 4 }] as never)
    await expect(checkPublicUrl("https://shop.example/")).rejects.toThrow("shop.example is not a public address")
    lookup.mockResolvedValue([{ address: "1.1.1.1", family: 4 }] as never)
    expect(await checkPublicUrl("https://shop.example/a b?q=1")).toBe("https://shop.example/a%20b?q=1")
    lookup.mockRejectedValue(new Error("ENOTFOUND"))
    await expect(checkPublicUrl("https://gone.example/")).rejects.toThrow("gone.example was not found")
  })
})

describe("publicFetch", () => {
  test("carries the request and the answer unchanged", async () => {
    const res = await publicFetch(`${OUTSIDE}/order?id=1`, { method: "POST", body: "a=1", headers: { authorization: "Bearer t" } })
    expect(await res.json()).toEqual({
      method: "POST", path: "/order?id=1", body: "a=1", auth: "Bearer t", host: `localhost:${outside.port}`, proxy: null,
    })
    expect((await (await publicFetch(`${OUTSIDE}/order?`)).json()).path).toBe("/order?")
    expect(await (await publicFetch(`${OUTSIDE}/gzip`)).text()).toBe("packed")
    expect((await (await publicFetch(`${OUTSIDE}/big`)).text()).length).toBe(3_000_000)
    const large = "x".repeat(3_000_000)
    expect((await (await publicFetch(`${OUTSIDE}/x`, { method: "POST", body: large })).json()).body.length).toBe(3_000_000)
    // A body of unknown length goes in chunks.
    const stream = new Response("in chunks").body!.pipeThrough(new TransformStream())
    expect((await (await publicFetch(`${OUTSIDE}/x`, { method: "POST", body: stream })).json()).body).toBe("in chunks")
    expect((await publicFetch(`${OUTSIDE}/cookies`)).headers.getSetCookie()).toEqual(["a=1", "b=2"])
  })

  test("does not follow a redirect inside", async () => {
    const res = await publicFetch(`${OUTSIDE}/to-inside`)
    expect(res.status).toBe(403)
    expect(await res.text()).toContain("not a public address")
    await expect(publicFetch(`${OUTSIDE}/to-file`)).rejects.toThrow()
    expect(hits).toBe(0)
  })

  test("NO_PROXY of the network does not change that, and stays as it was", async () => {
    for (const name of ["NO_PROXY", "no_proxy"]) {
      process.env[name] = "127.0.0.1,localhost"
      expect((await publicFetch(`${OUTSIDE}/to-inside`)).status).toBe(403)
      expect(process.env[name]).toBe("127.0.0.1,localhost")
      delete process.env[name]
    }
    expect(hits).toBe(0)
    await publicFetch(`${OUTSIDE}/x`)
    expect(["NO_PROXY" in process.env, "no_proxy" in process.env]).toEqual([false, false])
  })

  test("asks for the host it was given, not for one named in a header", async () => {
    const res = await publicFetch(`${OUTSIDE}/x`, { headers: { Host: "other.corp.example" } })
    expect(await res.json()).toMatchObject({ host: `localhost:${outside.port}` })
  })

  test("connects to the address it checked, though the name has moved since", async () => {
    spyOn(dns, "lookup")
      .mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }] as never)
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never)
    const res = await publicFetch(`http://moving.example:${inside.port}/`)
    expect(res.status).toBe(403)
    expect(hits).toBe(0)
  })

  test("dials the addresses it looked up, the next one when the first is dead", async () => {
    spyOn(dns, "lookup").mockResolvedValue([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }] as never)
    // No such name exists: only the looked-up address leads to the server.
    expect((await publicFetch(`http://wiki.corp.example:${outside.port}/x`)).status).toBe(200)
  })

  /** A server that sends these bytes, whatever is asked, and closes. */
  const answering = async (answer: string, use: (url: string) => unknown) => {
    const raw = createServer((socket) => {
      socket.on("error", () => {})
      socket.once("data", () => { socket.write(answer); setTimeout(() => socket.destroy(), 20) })
    })
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve))
    await use(`http://localhost:${(raw.address() as AddressInfo).port}/`)
    raw.close()
  }

  test("a site that is down is an error, not a page", async () => {
    let closed = ""
    await answering("", async (url) => { closed = url })
    await expect(publicFetch(closed)).rejects.toThrow()
    await expect(publicFetch(closed.replace("http:", "https:"))).rejects.toThrow("ECONNREFUSED")
    await answering("", (url) => expect(publicFetch(url)).rejects.toThrow())
  }, 3000)

  test("whatever a server answers reads as it does without the proxy", async () => {
    const page = (head: string, body = "page") => `HTTP/1.1 ${head}\r\n\r\n${body}`
    const read = (res: Promise<Response>) => res.then(async (r) => [r.status, r.statusText, await r.text()], () => "error").catch(() => "broke off")
    for (const [answer, method] of [
      [page("200 OK\r\ncontent-length: 4")], [page("200 OK")], [page("404 No Such Bakery\r\ncontent-length: 4")], [page("103 Early Hints", page("200 OK\r\ncontent-length: 4"))],
      // Breaks off.
      [page("200 OK\r\ncontent-length: 1000")], [page("200 OK\r\ntransfer-encoding: chunked", "4\r\npage\r\n")], [""],
      // Bytes after its end.
      [page("200 OK\r\ncontent-length: 4", "page and more")], [page("404 Not Found\r\ncontent-length: 4"), "HEAD"], [page("204 No Content")], [page("304 Not Modified")],
      // Odd.
      [page("200 OK\r\ntrailer: Expires\r\ncontent-length: 4")], [page("099 Odd\r\ncontent-length: 4")], [page("101 Switching Protocols\r\nupgrade: x\r\nconnection: upgrade")],
      [page("200 OK\r\ntransfer-encoding: identity")], [page(`200 OK\r\nx-long: ${"x".repeat(20_000)}\r\ncontent-length: 4`)], ["HTTP/1.1 200 OK\ncontent-length: 4\n\npage"], ["not http at all"],
    ] as const) {
      await answering(answer, async (url) => {
        const direct = await read(fetch(url, { method, keepalive: false }))
        expect([answer.slice(0, 60), await read(publicFetch(url, { method }))]).toEqual([answer.slice(0, 60), direct])
      })
    }
  }, 10_000)

  test("a header no request may have does not end the process", async () => {
    await publicFetch(`${OUTSIDE}/x`, { headers: { trailer: "Expires", "transfer-encoding": "x", connection: "upgrade", upgrade: "x" } }).catch(() => {})
    expect((await publicFetch(`${OUTSIDE}/x`)).status).toBe(200)
  })

  test("a reader that leaves early leaves no connection behind", async () => {
    const open = new Set<Socket>()
    const silent = createServer((socket) => { open.add(socket); socket.resume(); socket.on("error", () => {}); socket.on("close", () => open.delete(socket)) })
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve))
    const url = `http://localhost:${(silent.address() as AddressInfo).port}/`
    spyOn(dns, "lookup").mockImplementation((async () => { await Bun.sleep(60); return [{ address: "127.0.0.1", family: 4 }] }) as never)
    // 60 ms for the check, 60 ms in the proxy: one leaves during that lookup, one while it waits for the answer.
    for (const leaveAfter of [90, 200]) await expect(publicFetch(url, { signal: AbortSignal.timeout(leaveAfter) })).rejects.toThrow()
    await Bun.sleep(100)
    expect(open.size).toBe(0)
    silent.close()
  }, 3000)
})

describe("publicBrowserArgs", () => {
  /** What the proxy answers to `CONNECT`, which is how a browser asks for https and web sockets. */
  const tunnel = async (target: string, allowHalfOpen = false) => {
    const [server] = await publicBrowserArgs()
    const socket = connect({ port: Number(server!.split(":").at(-1)), host: "127.0.0.1", allowHalfOpen })
    socket.on("error", () => {})
    socket.write(`CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`)
    const answer = await new Promise<string>((resolve) => socket.once("data", (d) => resolve(d.toString())))
    return { socket, status: Number(answer.split(" ")[1]), answer }
  }

  test("loopback and WebRTC are not left out", async () => {
    expect(await publicBrowserArgs()).toEqual([
      expect.stringMatching(/^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/),
      "--proxy-bypass-list=<-loopback>",
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ])
  })

  test("the proxy is there for this machine only", async () => {
    const [server] = await publicBrowserArgs()
    const socket = connect(Number(server!.split(":").at(-1)), "127.0.0.2")
    expect(await new Promise<string>((resolve) => { socket.on("connect", () => resolve("open")); socket.on("error", () => resolve("closed")) })).toBe("closed")
    socket.destroy()
  })

  test("carries one request on one connection: the next may be for another host", async () => {
    const asked: string[] = []
    const keeping = createServer((socket) => { socket.on("error", () => {}); socket.on("data", (d) => { asked.push(d.toString()); socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok") }) })
    await new Promise<void>((resolve) => keeping.listen(0, "127.0.0.1", resolve))
    const [server] = await publicBrowserArgs()
    const socket = connect(Number(server!.split(":").at(-1)), "127.0.0.1")
    const host = `localhost:${(keeping.address() as AddressInfo).port}`
    socket.write(`POST http://${host}/1 HTTP/1.1\r\nhost: ${host}\r\nproxy-connection: keep-alive\r\ncontent-length: 2\r\n\r\nab`)
    await new Promise((resolve) => socket.once("data", resolve))
    socket.write("GET http://other.example/2 HTTP/1.1\r\nhost: other.example\r\ncookie: a=1\r\n\r\n")
    await new Promise((resolve) => socket.once("close", resolve))
    expect(asked).toEqual([`POST /1 HTTP/1.1\r\nhost: ${host}\r\ncontent-length: 2\r\nconnection: close\r\n\r\nab`])
    for (let i = 0; i < 3; i++) expect((await publicFetch(`http://${host}/`, { method: "POST", body: "ab" })).status).toBe(200)
    expect(asked.length).toBe(4)
    keeping.close()
  }, 3000)

  test("a tunnel ends on both sides, whichever side leaves", async () => {
    let atServer: Promise<unknown> | undefined
    const listening = createServer((socket) => { socket.resume(); socket.on("error", () => {}); atServer = new Promise((resolve) => socket.on("close", resolve)); socket.once("data", (d) => { if (String(d).startsWith("bye")) socket.destroy() }) })
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve))
    const target = `localhost:${(listening.address() as AddressInfo).port}`
    const leaving = await tunnel(target)
    leaving.socket.destroy()
    await atServer
    // The server hangs up in the middle of an upload, or was never asked: the rest is still read, or this side would never get to its end.
    for (const where of [target, "10.0.0.1:443"]) {
      const { socket } = await tunnel(where, true)
      socket.write("bye")
      for (let i = 0; i < 50; i++) { socket.write(Buffer.alloc(100_000)); await Bun.sleep(1) }
      await new Promise<void>((resolve) => socket.end(() => resolve()))
      socket.destroy()
    }
    listening.close()
  }, 3000)

  test("waits for a server that reads late, and not forever for one that never does", async () => {
    let got = 0
    const taken: Socket[] = []
    const late = createServer({ pauseOnConnect: true }, (socket) => { taken.push(socket); socket.on("error", () => {}); socket.on("data", (d) => { got += d.length }); socket.pause() })
    await new Promise<void>((resolve) => late.listen(0, "127.0.0.1", resolve))
    const target = `localhost:${(late.address() as AddressInfo).port}`
    const patient = await tunnel(target)
    patient.socket.end(Buffer.alloc(20_000_000))
    await Bun.sleep(200)
    expect(got).toBe(0)
    taken[0]!.resume()
    await new Promise((resolve) => taken[0]!.on("close", resolve))
    expect(got).toBe(20_000_000)

    const wait = globalThis.setTimeout
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => wait(run, ms === 30_000 ? 50 : ms)) as never)
    const stuck = await tunnel(target)
    const ended = new Promise((resolve) => stuck.socket.on("close", resolve))
    stuck.socket.write(Buffer.alloc(20_000_000))
    await ended
    taken[1]!.destroy()
    late.close()
  }, 5000)

  test("a slow server gets the end of an upload whose sender has left", async () => {
    for (let size = 1_000_000; size < 1_400_000; size += 37_777) {
      let got = 0
      let closed: () => void
      const ended = new Promise<void>((resolve) => { closed = resolve })
      const slow = createServer((socket) => {
        socket.on("error", () => {})
        socket.on("data", (d) => { got += d.length; socket.pause(); setTimeout(() => socket.resume(), 2) })
        socket.on("close", () => closed())
      })
      await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve))
      const { socket } = await tunnel(`localhost:${(slow.address() as AddressInfo).port}`)
      socket.end(Buffer.alloc(size))
      await ended
      expect(got).toBe(size)
      slow.close()
    }
  }, 5000)

  test("a tunnel to port 80 goes to port 80", async () => {
    spyOn(dns, "lookup").mockResolvedValue([{ address: "127.0.0.9", family: 4 }] as never)
    const { socket, status, answer } = await tunnel("localhost:80")
    // Whoever has a server on port 80 gets it; everybody else reads which port was tried.
    if (status !== 200) expect(answer).toContain("127.0.0.9:80")
    socket.destroy()
  })

  test("a tunnel delivers the whole answer when the server closes after it", async () => {
    const size = 3_000_000
    const large = createServer((socket) => { socket.on("error", () => {}); socket.once("data", () => socket.end(Buffer.alloc(size, "x"))) })
    await new Promise<void>((resolve) => large.listen(0, "127.0.0.1", resolve))
    for (let i = 0; i < 5; i++) {
      const { socket } = await tunnel(`localhost:${(large.address() as AddressInfo).port}`)
      let got = 0
      socket.on("data", async (d) => { got += d.length; socket.pause(); await Bun.sleep(1); socket.resume() })
      const ended = new Promise((resolve) => socket.on("close", resolve))
      socket.write("go")
      await ended
      expect(got).toBe(size)
    }
    large.close()
  }, 10_000)

  test("the proxy opens a tunnel outside and none inside", async () => {
    for (const target of [`127.0.0.1:${inside.port}`, "[::1]:443", "10.0.0.1:443"]) {
      const { socket, status } = await tunnel(target)
      expect([target, status]).toEqual([target, 403])
      socket.destroy()
    }
    const { socket, status } = await tunnel(`localhost:${outside.port}`)
    expect(status).toBe(200)
    socket.write("GET /through HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n")
    const page = await new Promise<string>((resolve) => { let s = ""; socket.on("data", (d) => { s += d }); socket.on("end", () => resolve(s)) })
    expect(page).toContain("/through")
    expect(hits).toBe(0)
  })
})
