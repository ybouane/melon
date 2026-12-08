# Windows host: direct access and the firewall

Direct access (`remote.access {direct:true}`, `core/src/remote/runtime.ts` `setDirect`) makes the Core listen on `::` /
`0.0.0.0` (the usual port, else any free one) so devices on the same network or tailnet connect straight to the computer.

Windows Firewall blocks inbound connections to a program until an allow rule exists. Options considered:

- **Per-user rule via `netsh advfirewall firewall add rule`**: needs an elevated token; a normal Melon cannot do it, and
  Melon will not ask for administrator rights or ship a helper service just for this.
- **Windows' own prompt**: the first time a program listens on a non-loopback address Windows shows "Allow access" (the
  person needs administrator consent once). Allowing it on private networks creates the rule for `node.exe`. This is the
  normal path for a real install and needs no code.
- **Loopback only**: unaffected by the firewall, but then direct access has no use.

Decision: Melon does not edit firewall rules. When the Core runs on Windows with direct access on, `remote.access` returns
`firewall: {platform, program, port}` and Connections shows a note: choose Allow on private networks when Windows asks;
otherwise the devices use the tunnel, and the exact `netsh` command (to run as administrator) is shown for later.

Fallback speed: clients probe the `direct` and `tunnel` routes in parallel (`docs/MELON-REMOTE.md`, "Routes") and take the
first server that answers `/v2/hello`, so a blocked direct route costs nothing; the tunnel answers. In a VM or on a server
without a prompt (no interactive user), the tunnel is the route, and `netsh` as above opens the direct one.
