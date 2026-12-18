# Building the oz-box Kody image from this fork

Branch `oz/live-v0.2.19` = upstream `v0.2.19` (f1afb13) + the MCP OAuth fix that prefers dynamic client registration
over a client metadata document (cherry-pick of 65a45f6 from `oz/live-v0.2.15`). The image adds the oz-box celld fork
binary (hazem3500/celld 1341861, 0.6.2+pr2, sha256 `936000c9…6d38`) over `/usr/local/bin/celld`.
Rollback tag: `oz-kody:0.2.15-dcr-65a45f6-celld0.6.2pr2`.

```sh
# 1. kody-celld from this branch (upstream Dockerfile; its celld 0.6.1 is replaced in step 2)
git clone -b oz/live-v0.2.19 https://github.com/hazem3500/kody-celld && cd kody-celld
COMMIT=$(git rev-parse --short HEAD)
docker pull node:24-bookworm-slim
NODE_BASE=$(docker image inspect node:24-bookworm-slim --format '{{index .RepoDigests 0}}')
docker build --platform linux/amd64 --build-arg KODY_CELLD_VERSION=0.2.19 -t oz-kody-src:0.2.19-dcr-$COMMIT .

# 2. overlay the oz-box celld fork binary (copied out of the live image with docker create + docker cp)
cp /path/to/celld oz/celld
echo '936000c9b2d27494c49af39dc94e18091cd1d516c10de4381069b925d71e6d38  oz/celld' | sha256sum -c
docker build --platform linux/amd64 -f oz/Dockerfile --build-arg BASE=oz-kody-src:0.2.19-dcr-$COMMIT \
  --build-arg KODY_VERSION=0.2.19 --build-arg KODY_FORK_COMMIT=$COMMIT --build-arg NODE_BASE_IMAGE=$NODE_BASE \
  -t oz-kody:0.2.19-dcr-$COMMIT-celld0.6.2pr2 oz/
rm oz/celld
docker run --rm --entrypoint sha256sum oz-kody:0.2.19-dcr-$COMMIT-celld0.6.2pr2 /usr/local/bin/celld
```

- `KODY_CELLD_VERSION=0.2.19` keeps `/health` reporting 0.2.19; the image tag and `zem.kody.commit` carry the fork commit.
- Builds are heavy (npm ci + vite): run them on a build box, not on oz-box.
