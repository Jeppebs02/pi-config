# Engagement harness

Enforcement for authorized testing engagements. Cyber rules apply only when an `engagement.yaml`
is found from the working directory up to `$HOME`. Without one, this layer does nothing.

**Status: phases 1 to 3 are built and tested. Phases 2 and 3 are NOT WIRED into Pi** (see "Wiring" below).

## Activation model

| Found | Result |
|---|---|
| No `engagement.yaml` from cwd up to `$HOME` | **inert**: normal Pi, nothing changes |
| Nearest `engagement.yaml` with current render artifacts | **active**: allowlisted tools only, every egress gated |
| Present but unusable (invalid or stale render, inside the repo, missing token env var) | **blocked**: every tool refused until fixed |

If cwd is outside `$HOME`, only cwd is searched. The banner `ENGAGEMENT: <name> (<path>)` prints on start.

## Per-engagement workflow

1. Create a folder for the engagement, outside the repo. Put `engagement.yaml` in it, based on
   `references/engagement.example.yaml`. The agent drafts it from the pasted RoE; you review it.
2. Validate and render:
   ```
   python3 pi/agent/skills/cyber/engagement/scripts/validate.py <folder>/engagement.yaml
   python3 pi/agent/skills/cyber/engagement/scripts/render.py <folder>/engagement.yaml [--nftables]
   ```
   Artifacts go to `<folder>/.engagement/`. Re-render after every manifest edit. A stale render blocks.
3. Push the scope to Burp (dry run first):
   ```
   node pi/agent/skills/cyber/engagement/extension/src/burp-sync.ts <folder>
   node pi/agent/skills/cyber/engagement/extension/src/burp-sync.ts <folder> --apply --fresh-project
   ```

## Startup checklist (every engagement)

- [ ] Reviewed `engagement.yaml` against the RoE. `never_submit` and `authorized_only` are `true`.
- [ ] `rules.automated_scanning` is `false` for Pluto (no unattended bulk scanning). Human-directed ffuf/sqlmap/nmap/feroxbuster stay available when you are at the keyboard. Burp active scan, intruder and crawler stay off in every program for now.
- [ ] Re-rendered after the last manifest edit (`render.py`).
- [ ] **Fresh Burp project for this engagement.** burp-mcp cannot clear scope, so an old include stays unless the project is new.
- [ ] Eyeballed Burp's **Target > Scope** tab. The API cannot list the current scope.
- [ ] Set Burp's **Proxy > Drop out-of-scope requests** in the UI. The API cannot set it, so it is a manual step.
- [ ] Export the variable named in `identity.token_env` in the shell that starts Pi. Never put the token in a file.
- [ ] `burp-sync.ts --apply --fresh-project` reported every probe `ok`.

## Rules the code enforces

- **Scope:** default deny. Deny entries win. Wildcards match subdomains only.
- **Egress through Burp (class B):** connection target and any Host header must agree, both in scope. Raw requests need exactly one Host header. Redirects are forced off. Batches are paced inside Burp.
- **Rate:** one global bucket for every request (capacity 1, so no bursts, at least 1/rps apart). Each request holds an in-flight entry until it finishes. A scanner claims ALL egress: it waits for in-flight requests to finish, blocks new grants while it runs, and is killed if its heartbeat claim is lost. Scanners also get the tool's native rate flag.
- **Identity:** every request carries the identity headers. Burp gets them as arguments, raw requests as inserted header lines, exec tools as their own flags.
- **Exec:** argv only, no shell. Per-tool flag allowlist: unknown flags are refused. Interpreters are not allowed.
- **Redirects (verified live on loopback):** curl does not follow by default (`-L` not allowed). ffuf does not follow by default (`-r` refused, and `-recursion` is refused because it is redirect-based). sqlmap follows by default (10 hits) and is forced to `--ignore-redirects` (0 hits). feroxbuster follows one redirect by default with `-r` following 15, and has no flag to disable it, so it is refused until a scope-enforcing proxy contains it.
- **DNS guard (interim):** before any connection, every host (scoped_http, Burp, exec) is resolved and refused if any answer is loopback, RFC1918, CGNAT, link-local (including 169.254.169.254), ULA or multicast, unless an allow cidr in the manifest explicitly covers it. Resolved IPs go into the audit log. Known limit: check-then-connect, so DNS rebinding is not closed until the nftables backstop.
- **nftables backstop:** explicit opt-in (`render.py --nftables` or `backstop.nftables: true`), default off, and not tied to autonomy.
- **Burp tools:** class A (read/local) allowed. Class B gated. Everything else off: scanners, config-editing, direct-send tools, `render_response`, `send_batch` (until paced per request), and anything unknown.
- **Scanner tools (exec):** gated on scope and rate like every other tool. They are not gated on who is at the keyboard. Autonomy is advisory only (see below).
- **Autonomy (soft):** `rules.autonomous` and whether a human is present are logged in the banner and the audit trail. They never empty the toolset or refuse a tool you requested.
- **Identity:** the User-Agent carries the token on every request. X-BugBounty is a fallback for paths that cannot set a UA; none is sent today.
- **Audit:** `<folder>/.engagement/audit.jsonl`, fsynced before each send. If the write fails, nothing is sent. Secrets are redacted.
- **Refusals:** every refusal is audited with its reason.

## Known limits (read these)

- The exec policy is a per-tool flag allowlist, not a sandbox. The OS-level backstop (nftables, phase 5) is the containment for what the policy cannot see.
- nmap is discovery only: no scripts, version detection or OS detection, because none of them can carry the identity header.
- `request_sequence`, `modify_and_resend`, `send_via_proxy`, `helper_login` and the active-scan family are off. Each is listed with its reason in `burp-gate.ts`.
- Burp scope: verified in a throwaway project that `https://<host>` (no `/*`) is accepted and `/scope/check` then reports in scope. Wildcards and regexes are rejected by Burp, so wildcard and CIDR entries are enforced by the tool gate only.
- Identity token placement (appended to the fallback header value, or to the User-Agent) is an assumption to confirm against the program's requirement text.
- Tokens passed as exec arguments are visible to same-user processes via `/proc` while the tool runs.

## Wiring (not done yet)

The extension is `extension/index.ts`. It is not in `pi/agent/extensions/`, so Pi does not load it.
Wire it only after the live checks pass: run burp-mcp `/status` and `/scope/check` against a running Burp,
confirm the pattern format, then symlink or copy `extension/` to `pi/agent/extensions/engagement/`.

## Findings and oracles (phase 3)

- **Oracles** (`src/oracles/`): deterministic checks. A finding is `confirmed` only when one passes.
  - `sqli`: boolean and in-band canary, in string and numeric contexts. No time-based check.
  - `oob`: SSRF and XSS through the OOB provider. The callback domain must sit under `oob_collab`. A DNS-only hit is `needs_manual`.
  - `idor`: known records, two accounts. Owner control must pass, then the attacker must get the owner's value.
- **Tools:** `oracle_check` runs one oracle and returns a `check_id`. `finding_draft` records a finding from that
  `check_id`. Target, evidence and PoC come from the check, so the model cannot set a verdict.
- **Storage:** `<engagement>/findings/<id>.md` (machine record in the first json block) and `<id>.http`. The folder
  must not resolve inside the repo, or the write is refused. `known-records.json` lives there too; it holds env var
  names, never values.
- **PoCs:** curl and raw HTTP from the same captured request. The token, cookies and any auth header are
  `$ENGAGEMENT_TOKEN` or `$ENG_<HEADER>` references. Export them before running. Values are never written.
- **Dedup:** fingerprint = hash(vuln_class, host, normalized endpoint, method, param). Numeric and UUID segments
  become `{id}` and query values are dropped. A second finding with the same fingerprint is refused.
- **OOB poll exemption:** `policy.oob_host` allows GET on the provider's poll path only. It never adds target scope.
  No HTTP-based provider is wired yet; the Burp Collaborator adapter uses the local burp-mcp API, whose
  `/collaborator/*` paths are unverified (check them live before a run).

## Tests

```
cd pi/agent/skills/cyber/engagement/scripts && python3 -m unittest discover -s tests
cd pi/agent/skills/cyber/engagement/extension && node --test tests/
```
