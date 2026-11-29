# MCP tool profiles (limited OAuth grants)

A normal MCP OAuth grant is the whole assistant: `search` + `execute` and the Kody
API. A **tool profile** is a limited grant that sees a fixed list of named tools,
each bound to one saved package export, and nothing else. It exists so a chat
host such as ChatGPT can trigger a few of your own workflows without holding a
token that can run arbitrary code.

## What a profile token can and cannot do

|                                          | Full grant                                | Profile grant                           |
| ---------------------------------------- | ----------------------------------------- | --------------------------------------- |
| `tools/list` on `/mcp`                   | `search`, `execute`                       | the profile's tools only                |
| `search`, `execute`, any other tool name | yes                                       | `tool_not_allowed` tool error (audited) |
| `/v1`, `/api/*`                          | yes                                       | `403 profile_token_not_allowed`         |
| `/admin`, package apps, signin           | as before (admin token / browser session) | not accepted                            |
| `/oauth/userinfo`                        | yes                                       | yes (identity only)                     |
| Refresh                                  | rotates                                   | rotates, keeps the profile              |

- **Forced profiles.** An OAuth client whose registered redirect URIs include a
  ChatGPT/OpenAI host (`chatgpt.com`, `*.chatgpt.com`, `openai.com`,
  `*.openai.com`) is forced into the `chatgpt` profile at consent. This is decided
  from the client registration, so the client cannot ask its way out of it, and it
  is re-checked on every token use (a grant made before this feature still
  resolves as limited).
- **Opt-in.** Any other client may ask for a configured profile with scope
  `kody:profile:<name>`. Unconfigured profile scopes are dropped.
- **Never widens.** The profile is stored on the grant scope
  (`kody:profile:<name>`) and on every token row (`oauth_tokens.profile`).
  Re-authorizing unions scopes, so a limited grant stays limited until the user
  revokes it under Account → MCP clients.
- **Fail closed.** A forced client with no configured profile gets no tools. A
  broken config yields no profiles (logged once at start).
- **Consent** says "Limited access (`<profile>` tools)" instead of the full-grant
  warning.

## Calls and audit

A profile tool call runs its bound export with `kind: 'package'` and these params:
the tool arguments, plus `caller: { via: <profile>, tool, grantId, clientName }`
set by the server (a client-sent `caller` is overwritten). The client gets
`{ ok, result }` or `{ ok: false, error }`, never run logs or gateway details.

Every call, run or refused, appends one audit entry `mcp_profile.call` with the
tool name as target and `{ profile, grantId, clientName, outcome }` as details
(`ok` / `error` / `refused`). Arguments are never logged.

The bound export runs with the user's normal package permissions, so the package
is the security boundary: keep its exports narrow and review changes to it.

## Configuration

`KODY_MCP_TOOL_PROFILES` holds the JSON (or base64 of the JSON);
`KODY_MCP_TOOL_PROFILES_FILE` points the container entrypoint at a JSON file (for
example on the data volume), which it inlines as base64. Changes take effect on
the next restart.

```json
{
  "profiles": {
    "chatgpt": {
      "description": "Shown to the client as the server instructions.",
      "tools": [
        {
          "name": "t3_start",
          "title": "Start a T3 thread",
          "description": "Start a coding thread in a personal project.",
          "package": "@oz/chatgpt",
          "export": "t3_start",
          "inputSchema": {
            "type": "object",
            "properties": { "project": { "type": "string" }, "prompt": { "type": "string" } },
            "required": ["project", "prompt"]
          },
          "annotations": { "readOnlyHint": false, "openWorldHint": false }
        }
      ]
    }
  }
}
```

- Profile names: `^[a-z][a-z0-9-]{0,31}$`. Tool names: letters, digits, `_`, `-`.
- `search` and `execute` cannot be bound. `destructiveHint` is always `false`.
- `package` must be `@scope/name`; `export` defaults to `.`.

Smoke: `node smoke/run.mjs --only tool-profiles` (CI runs it with a one-tool
profile and `SMOKE_REQUIRE_PROFILE_TOOLS=1`).
