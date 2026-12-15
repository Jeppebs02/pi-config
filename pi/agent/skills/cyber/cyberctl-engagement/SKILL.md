---
name: cyberctl-engagement
description: Use cyberctl (the cyber-harness CLI) for an HTB box, CTF, or bug-bounty program on Linux - scoped recon/scan/web/mobile/AD/Windows/cracking tooling with scope enforcement, a job queue and an audit log. Use when the user says something like "we're working an HTB box", "connect to the OpenVPN and look at <IP>", or names a CTF/bug-bounty target, on a machine that has cyberctl installed. Linux only; this skill is inert anywhere cyberctl is not on PATH, including Windows.
---

# cyberctl engagements (HTB / CTF / bug bounty)

`cyberctl` is a separate, Linux-only tool (not a pi extension or MCP server): a manifest-driven
harness that scopes, rate-limits, proxies and audits a fixed catalogue of security tools
(port scanning, web recon/fuzzing/sqli/nuclei, mobile frida, a local CVE lookup, AD/SMB
enumeration, Kerberos attacks, credential dumping, one-command lateral movement, offline
hash cracking, and a scoped raw-TCP payload send). It is run as a normal CLI command. This
skill only applies when it is installed.

## 0. Check it's there

```
command -v cyberctl
```

If that prints nothing, say so and stop — do not try to install it yourself or fall back to
treating this as a normal, unscoped task without saying that's what you're doing. (If you
know where the `cyber-harness` repo is checked out, you can mention `uv tool install -e .`
run from it as the fix, but installing things is the user's call.)

## 1. Engagements live in their own folder, outside any repo

`cyberctl` discovers its manifest by walking up from the current directory (git-style), so
`cd` into (or create) a dedicated folder first, e.g. `~/Documents/HTB/Machines/<box-name>/`
for an HTB box. Never run it from inside the cyber-harness repo itself or treat the repo as
an engagement.

## 2. HTB: connect the VPN first

HTB boxes are only reachable over HTB's OpenVPN. Check first:

```
ip link show tun0          # already connected?
```

If not, the user needs their `.ovpn` file (commonly under `~/Documents/HTB/`, e.g.
`machines_eu-3.ovpn` or `*_EU.ovpn`) and runs (needs sudo, so ask the user to run it, or
confirm before running it yourself):

```
sudo openvpn --config <path-to>.ovpn
```

Wait for `tun0` to appear before going further. `cyberctl`'s network confinement routes by
destination IP through whatever the host's own routing table picks — once the VPN is up,
that's correctly `tun0` for HTB's `10.10.x.x` range, with no extra config needed.

## 3. Scaffold the manifest (ask, never guess)

Ask, in one batch, before running anything:
- Engagement name/slug (e.g. the box name).
- **Authorization**: for HTB/CTF this is simply "HTB lab" / the CTF's name — but always ask
  and record it; never invent it. For a bug-bounty target, this needs the program name and
  handle, and a much more careful setup (see the cyber-harness repo's own
  `skills/setup-engagement/SKILL.md` for the full bug-bounty question set, including
  rate limits, origin checks and credential references — that level of care does not apply
  to HTB/CTF boxes, which is why this skill doesn't repeat it here).
- In-scope: the box's VPN IP (`--in-cidrs 10.10.11.22/32`) and hostname if one is known
  (`--in-hosts box.htb,*.box.htb`).

Then scaffold and validate:

```
cyberctl engagement init --name <box> --type htb \
  --authorized-by "Hack The Box lab" \
  --in-cidrs 10.10.11.22/32 [--in-hosts box.htb,*.box.htb]
cyberctl engagement validate
```

`htb`'s defaults are already permissive on purpose (autonomy `exploit`, 50 rps / 4 jobs, no
required approvals) — there's no need to loosen anything further for a lab box. Show the
user the resolved scope before doing anything scoped.

## 4. Locking — the one step you cannot do yourself

```
cyberctl engagement lock
```

This requires a real terminal: it prints the manifest and makes the user type `yes` by
hand. That is by design, not a bug to route around — it is the one point where a human
reviews the scope before it becomes enforced, and it refuses to run non-interactively on
purpose. Tell the user the manifest is ready and ask them to run `cyberctl engagement lock`
themselves; do not attempt to script, pty-automate, or otherwise answer that prompt for
them. Everything after lock (`net up`, the tools, `net down`) is yours to drive normally.

## 5. Working the box

```
cyberctl net up                     # brings up the namespace + scope proxy
cyberctl tools list                 # see the full catalogue with profiles
cyberctl scan ports --profile scan.full --target <ip>       # example
cyberctl recon web --domain <host>                           # example
cyberctl ad enum --targets <dc-ip> --profile smb|ldap        # anonymous SMB/LDAP enum
cyberctl ad kerberos --targets <dc-ip> --domain <d> --profile asrep --users-ref common
cyberctl ad secrets --targets <dc-ip> --domain <d> --credential NAME   # secretsdump, needs a credential
cyberctl windows exec --target <ip> --command "whoami /all" --credential NAME --profile wmiexec|winrm
cyberctl crack hash --hash-ref <artifact-from-ad-kerberos-or-secrets> --profile ntlm|kerberoast|asrep
cyberctl pwn deliver --target <ip>:<port> --payload-ref <name>   # raw TCP send/receive only
cyberctl cve lookup --product <p> --version <v>              # known CVEs, offline, no scope needed
cyberctl job result --id <job-id>   # async tools return a job id
cyberctl net down                   # tear down when done
```

Run `cyberctl tools list --json` to see exact commands/flags/profiles rather than guessing
any of the above.

**Credentials for AD/Windows tools live in the manifest, not on the command line.** `ad
secrets`, `windows exec`, and `ad kerberos --profile kerberoast` all need `--credential NAME`,
where `NAME` names an entry under the manifest's `credentials:` block (`kind: basic` for a
username+password pair, `secret` for a password with `--username`, or `hash` for an NTLM
hash once you're past the first foothold — pass-the-hash). If the engagement has no
credential yet, ask the user for it and add it with `cyberctl engagement init`'s credential
flags or by editing the manifest, rather than ever putting a secret value in an argv yourself
— cyberctl's own root helper is the only thing that ever sees the resolved value. AS-REP
roasting (`ad kerberos --profile asrep`) and credentialed enum make real failed/authenticated
logons against a domain controller; HTB boxes have no lockout policy, but say so if you're
ever pointed at something that might.

**cyberctl does not cover everything an HTB box needs.** It wraps recon, web (fuzz/sqli/
nuclei/requests), port scanning, mobile frida, the CVE lookup, AD/SMB enumeration, Kerberos
attacks, credential dumping, one-command remote execution, offline hash cracking, and a
scoped raw-TCP send. It does **not** wrap binary exploit development, interactive reverse
shells, Metasploit, hydra, or general post-exploitation beyond one command at a time. For
those, use plain shell tools as you normally would — that's expected and fine; cyberctl is
the scoped/audited path for the slice of the work it covers, not a requirement to route
everything through it.
