# Building the oz-box Kody image from this fork

Live today: `oz-kody:0.2.15-celld0.6.2pr2` = upstream `ghcr.io/kody-hq/kody-celld:0.2.15` with the oz-box
celld fork binary (hazem3500/celld 1341861, 0.6.2+pr2, sha256 `936000c9…6d38`) copied over `/usr/local/bin/celld`.
Keep that tag as the rollback.

This fork's `oz/v0.2.15` branch is upstream `v0.2.15` plus MCP tool profiles (docs/mcp-tool-profiles.md), so the
only behaviour change against live is the tool-profile feature.

```sh
# 1. kody-celld from this branch (upstream Dockerfile; official celld 0.6.1 as in v0.2.15)
git clone -b oz/v0.2.15 https://github.com/hazem3500/kody-celld && cd kody-celld
COMMIT=$(git rev-parse --short HEAD)
docker build --build-arg KODY_CELLD_VERSION=0.2.15 -t oz-kody-src:0.2.15-profiles-$COMMIT .

# 2. overlay the oz-box celld fork binary (same file the live image carries)
cp /home/hazem/build/kody-0.2.8-fork/celld oz/celld
echo '936000c9b2d27494c49af39dc94e18091cd1d516c10de4381069b925d71e6d38  oz/celld' | sha256sum -c
docker build -f oz/Dockerfile --build-arg BASE=oz-kody-src:0.2.15-profiles-$COMMIT \
  --build-arg KODY_FORK_COMMIT=$COMMIT -t oz-kody:0.2.15-profiles-$COMMIT-celld0.6.2pr2 oz/
rm oz/celld
```

- `KODY_CELLD_VERSION=0.2.15` keeps `/health` reporting 0.2.15, so the version-based release watch does not see a
  new upstream release; the image tag and the `zem.kody.commit` label carry the fork commit.
- Builds are heavy (npm ci + vite): run them where Deploy-O-Bot builds images, not as a side effect elsewhere.

## Turning the profile on

1. Install `@oz/chatgpt` from hazem3500/oz-home main (`packageInstall github:hazem3500/oz-home/packages/@oz/chatgpt`).
2. Put the profile config on the data volume, e.g. `/data/mcp-tool-profiles.json`, copied from oz-home
   `packages/@oz/chatgpt/profile.example.json`.
3. Set `KODY_MCP_TOOL_PROFILES_FILE=/data/mcp-tool-profiles.json` in the container environment (compose.yaml
   passes it through; the entrypoint inlines it as base64 into the Worker vars). Restart once.
4. Without the variable the feature is still on in its fail-closed form: ChatGPT/OpenAI clients are forced into
   `chatgpt` and see no tools; every other client is unchanged.

## Proof after rollout

DCR with `https://chatgpt.com/connector_platform_oauth_redirect`, consent shows "Limited access", token scope has
`kody:profile:chatgpt`, `tools/list` = the seven `@oz/chatgpt` tools, `execute`/`search` → `tool_not_allowed`,
`GET /v1/packages` → 403, a full-grant client still lists `search` + `execute`, and `admin/audit?action=mcp_profile.call`
shows the calls without arguments. `node smoke/run.mjs --only tool-profiles` covers the same flow against a test node.
