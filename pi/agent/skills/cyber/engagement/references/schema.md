# engagement.yaml schema

The manifest lives in the **engagement folder**, never in the pi-config repo. Validation is
strict and fail-closed: unknown keys, duplicate keys, wrong types and inline credentials are
errors. `scripts/validate.py <file>` checks a manifest; `scripts/render.py <file>` validates and
writes the enforcement artifacts to `<engagement folder>/.engagement/`.

Only the optional sections (`oob_collab`, `notes`, `code`) may be omitted.

## program
| Key | Type | Notes |
|---|---|---|
| `name` | slug | `[a-z0-9][a-z0-9-]{1,62}`. Used in banners and output. |
| `platform` | string | Informational. |
| `private` | bool | |
| `first_blood_taken` | bool | Informational. |

## scope
Hosts are hostnames only. No scheme, port or path. Three forms are accepted:
- `host.example.com`: exact host
- `*.example.com`: subdomains only. The apex `example.com` needs its own line.
- CIDR (`10.0.0.0/24`) or IP (`192.0.2.7`)

| Key | Type | Notes |
|---|---|---|
| `web` | host list | Required (may be empty if another asset type is listed). |
| `android` | list of `{package}` | applicationId. Used to gate Frida attach. |
| `ios` | list of `{app_id}` | Bundle id. |
| `backend.rule` | `explicit_only` \| `subdomains_of_web` | Recorded for review. Only `backend.hosts` is allowed. |
| `backend.hosts` | host list | |
| `leniency` | string | Informational. Not enforced. |
| `deny` | host list | **Deny wins over allow.** |
| `on_unknown_asset` | `block` \| `ask` | Applies to anything not matched above. |

At least one web, backend, android or ios asset is required.

## rules
| Key | Type | Notes |
|---|---|---|
| `rate_limit_rps` | number, > 0 and ≤ 1000 | **Global** cap across every tool and egress path, including Burp. |
| `autonomous` | `prohibited` \| `allowed` | Advisory: shown in the banner and logged. Never a gate; it does not refuse tools. Note: `render.py` still skips the nftables backstop when it is `prohibited`. |
| `human_directed` | bool | |
| `never_submit` | **must be `true`** | The agent never submits to a bounty platform. |
| `one_vuln_per_report` | bool | |
| `social_eng` | bool | |
| `dos` | bool | |
| `own_accounts_only` | bool | |
| `automated_scanning` | bool | Reads as "unattended bulk scanning permitted". `false` (Pluto) means no unattended scanning. Burp Class C (active scan, crawler, intruder) stays off regardless in this phase. Exec scanner tools (ffuf, sqlmap, nmap, feroxbuster) are not gated by this field: they run only with a human present, gated by the scanner slot and their native rate flag. |

## origin
| Key | Type | Notes |
|---|---|---|
| `authorized_only` | **must be `true`** | |
| `note` | string | Reference to the RoE or policy you accepted. |

## identity
| Key | Type | Notes |
|---|---|---|
| `user_agent` | printable ASCII, ≤ 200 chars | Injected on every outbound request. |
| `fallback_header` | `{name, value}` | Added as well, for example `X-BugBounty`. |
| `token_env` | env var name | **Name only.** The token value is read from the environment at runtime and is never written to any file. |

Any key that looks like a credential (`token`, `secret`, `password`, `api_key`, `credential`)
is rejected anywhere in the file. The only allowed form is a `*_env` key.

## oob_collab (optional)
`host`: a plain hostname (no wildcard or IP). `provider`: informational.

Rendered as `policy.json: oob_host`. It is a poll exemption only: GET on the provider's poll path. It never
adds a target scope entry. Oracles require the provider's callback domain to sit under this host.

## notes (optional)
| Key | Type | Notes |
|---|---|---|
| `free` | string | Context for the agent. Never put credentials here. |
| `out_of_scope_classes` | list of strings | Findings in these classes are dropped at triage. |

## code (optional)
`source_paths`: relative paths inside the engagement folder. They must exist, and they cannot
use `..`, absolute paths, or symlinks that escape the folder. Used as semgrep targets.

## backstop (optional)
| Key | Type | Notes |
|---|---|---|
| `nftables` | bool | Default `false`. Renders the OS-level egress backstop. Independent of `autonomous`. |

## Rendered outputs (`<engagement>/.engagement/`)
| File | Contents |
|---|---|
| `scope.txt` | `allow\|deny <host\|wildcard\|cidr> <value>` lines. Default deny. |
| `policy.json` | Global rate cap, Burp throttle (= rate_limit_rps), autonomous flag, mobile ids, out-of-scope classes. |
| `identity.json` | User agent, fallback header, token env var name. Never the value. |
| `burp-scope.json` | Burp project scope as regex, drop-out-of-scope on, throttle. CIDRs and wildcards are listed as unmapped (Burp cannot hold them). |
| `semgrep-targets.txt` | Absolute paths of `code.source_paths`. |
| `nftables.nft` | Only with `render.py --nftables` or `backstop.nftables: true`. Explicit opt-in, default off. Not tied to `autonomous`. |

The TypeScript enforcement reads only these outputs. It never parses `engagement.yaml`.
`source_sha256` in each JSON file ties it to the manifest it came from.
