/** Direct routes: which addresses a server advertises, which peers its direct listener talks to, and the helpers. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { NetworkInterfaceInfo } from "node:os";
import { acceptsPeer, directAddresses, directUrl, parseTailscaleStatus, onTailnet } from "../src/remote/addresses.js";
import { bonjourSid, parseAvahiBrowse, parseDnsSdLookup } from "../src/remote/bonjour.js";
import { igdControl } from "../src/remote/portmap.js";
import { RemoteRuntime } from "../src/remote/runtime.js";

const v4 = (address: string, internal = false): NetworkInterfaceInfo =>
  ({ address, family: "IPv4", internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null }) as NetworkInterfaceInfo;
const v6 = (address: string): NetworkInterfaceInfo =>
  ({ address, family: "IPv6", internal: false, netmask: "ffff:ffff:ffff:ffff::", mac: "00:00:00:00:00:00", scopeid: 0, cidr: null }) as NetworkInterfaceInfo;

const mac = {
  lo0: [v4("127.0.0.1", true)],
  en0: [v4("192.168.1.20"), v6("fe80::1"), v6("2a01:cb00:1:2::10"), v6("2a01:cb00:1:2::11"), v6("2a01:cb00:1:2::12")],
  utun4: [v4("100.101.102.103"), v6("fd7a:115c:a1e0::1234")],
  utun5: [v4("100.96.0.2")], // Cloudflare WARP: same range, not Tailscale
  bridge100: [v4("192.168.64.1")], // the VM host bridge
  awdl0: [v6("fe80::2")],
  vmnet8: [v4("172.16.5.1")],
};

test("a Mac advertises its LAN, its tailnet and two global IPv6 addresses, not bridges, VM nets or WARP", () => {
  assert.deepEqual(directAddresses({ interfaces: mac, platform: "darwin" }), [
    { address: "192.168.1.20", via: "lan" },
    { address: "100.101.102.103", via: "tailnet" },
    { address: "2a01:cb00:1:2::10", via: "ipv6" },
    { address: "2a01:cb00:1:2::11", via: "ipv6" },
  ]);
  assert.deepEqual(directAddresses({ interfaces: mac, platform: "darwin", ipv6: false }).map((a) => a.via), ["lan", "tailnet"]);
});

test("a cloud VM advertises only its tailnet (its private network is its provider's)", () => {
  const vm = { ens3: [v4("10.0.0.5"), v6("2001:41d0:1:2::5")], docker0: [v4("172.17.0.1")], tailscale0: [v4("100.70.1.2")], "veth1a2b": [v4("172.18.0.1")] };
  assert.deepEqual(directAddresses({ interfaces: vm, platform: "linux", onCloudVm: true }), [{ address: "100.70.1.2", via: "tailnet" }]);
  assert.deepEqual(directAddresses({ interfaces: vm, platform: "linux" }).map((a) => a.address), ["10.0.0.5", "100.70.1.2", "2001:41d0:1:2::5"]);
});

test("IPv6 addresses go in brackets", () => {
  assert.equal(directUrl("2a01::1", 43118), "ws://[2a01::1]:43118");
  assert.equal(directUrl("192.168.1.2", 43118), "ws://192.168.1.2:43118");
});

test("the direct listener talks to its networks' peers only, unless a router port is mapped", () => {
  const home = { ipv6: true, mapped: false };
  for (const a of ["127.0.0.1", "::1", "192.168.1.7", "::ffff:10.0.0.9", "172.20.1.1", "100.64.0.1", "fd7a:115c:a1e0::9", "fe80::1", "fd12::1", "2a01::5"])
    assert.ok(acceptsPeer(a, home), a);
  for (const a of ["8.8.8.8", "::ffff:203.0.113.4", undefined]) assert.ok(!acceptsPeer(a, home), String(a));
  assert.ok(!acceptsPeer("2a01::5", { ipv6: false, mapped: false }), "a cloud VM's public IPv6 peers");
  assert.ok(acceptsPeer("203.0.113.4", { ipv6: false, mapped: true }), "a mapped port is open to the internet on purpose");
});

test("Tailscale status: the MagicDNS name while running only", () => {
  assert.deepEqual(parseTailscaleStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "Studio.tail-abc.ts.net." } })), { dnsName: "studio.tail-abc.ts.net", running: true });
  assert.equal(parseTailscaleStatus(JSON.stringify({ BackendState: "Stopped", Self: { DNSName: "a.ts.net." } }))!.running, false);
  assert.equal(parseTailscaleStatus("not json"), null);
  assert.equal(parseTailscaleStatus(JSON.stringify({ Self: { DNSName: "bad name;rm" } }))!.dnsName, null);
});

test("Bonjour: the sid is a hash of the server id, and both browsers' output parse", () => {
  const sid = bonjourSid("ms2_abc");
  assert.equal(sid, createHash("sha256").update("melon-bonjour/1\nms2_abc").digest("hex").slice(0, 16));
  assert.match(sid, /^[0-9a-f]{16}$/);
  assert.deepEqual(parseDnsSdLookup(` 1:23:45.789  Melon\\0322a._melon._tcp.local. can be reached at studio.local.:43118 (interface 4)\n v=1 sid=${sid}\n`), { host: "studio.local", port: 43118, sid });
  assert.deepEqual(parseAvahiBrowse(`+;eth0;IPv4;Melon x;_melon._tcp;local\n=;eth0;IPv4;Melon x;_melon._tcp;local;box.local;192.168.1.9;43118;"v=1" "sid=${sid}"\n`), [{ sid, address: "192.168.1.9", port: 43118 }]);
});

test("UPnP: the WAN service's control URL", () => {
  const xml = `<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3f</controlURL></service><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></serviceList></device></root>`;
  assert.deepEqual(igdControl(xml, "http://192.168.1.1:5000/rootDesc.xml"), { service: "urn:schemas-upnp-org:service:WANIPConnection:1", controlUrl: "http://192.168.1.1:5000/ctl/IPConn" });
  assert.equal(igdControl("<root/>", "http://x/"), null);
});

test("settings: direct follows the tunnel unless the person chose; old files' `direct: false` wasn't a choice", () => {
  assert.equal(RemoteRuntime.effective({ tunnel: true, direct: false }).direct, true);
  assert.equal(RemoteRuntime.effective({ tunnel: false, direct: false }).direct, false);
  assert.equal(RemoteRuntime.effective({ tunnel: false, direct: true }).direct, true, "an old explicit on stays on");
  assert.equal(RemoteRuntime.effective({ tunnel: true, directChoice: false }).direct, false, "a choice of off wins");
  assert.equal(RemoteRuntime.effective({ tunnel: false, directChoice: true }).direct, true);
  assert.equal(RemoteRuntime.effective({}).portMapping, undefined, "port mapping is off unless turned on");
  // Saved and read back, a computed `direct: true` is not mistaken for a choice: turning the tunnel off turns it off.
  const saved = RemoteRuntime.effective({ tunnel: true });
  assert.equal(RemoteRuntime.effective({ ...saved, tunnel: false }).direct, false);
  assert.equal(RemoteRuntime.effective({ ...RemoteRuntime.effective({ tunnel: false, directChoice: true }), tunnel: false }).direct, true);
});

test("Tailscale is only asked while the machine is on its tailnet (running the Mac app's CLI would start Tailscale)", () => {
  const v4 = (address: string) => ({ address, family: "IPv4", internal: false, netmask: "", mac: "", cidr: null }) as never;
  const v6 = (address: string) => ({ address, family: "IPv6", internal: false, netmask: "", mac: "", cidr: null, scopeid: 0 }) as never;
  assert.equal(onTailnet({ en0: [v4("192.168.0.12")], utun3: [v6("fe80::1")] }), false, "no tailnet address: not asked");
  assert.equal(onTailnet({ en0: [v4("192.168.0.12")], utun4: [v4("100.101.102.103"), v6("fd7a:115c:a1e0::1234")] }), true, "the macOS tailnet utun");
  assert.equal(onTailnet({ tailscale0: [v4("100.101.102.103")] }), true, "Linux's tailscale0");
  assert.equal(onTailnet({ utun5: [v4("100.96.0.2")] }), false, "a 100.64/10 VPN that isn't Tailscale (WARP)");
});
