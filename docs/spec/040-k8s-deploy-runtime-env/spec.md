---
id: spec-040-k8s-deploy-runtime-env
title: Spec 040 — k8s deploy provisions Work runtime env
sidebar_label: 040 K8s Deploy Runtime Env
---

# Feature spec — `040-k8s-deploy-runtime-env`

## 1. Summary

Make `deploy_k8s.yaml` materialize a `${WORK_SLUG}-runtime-env` Kubernetes
Secret from the app runtime env the platform pushes on a k8s deploy, and mount
it on the Deployment via `envFrom`. This is the template half of the
platform-side `WorkRuntimeEnvService` (ever-works `DeployService.ensureRuntimeEnv`).

## 2. Motivation

A freshly-built directory site deployed to k8s **500s** at first render —
`[auth] AUTH_SECRET must be set in production` — because the Deployment only
carried `NODE_ENV/PORT/HOSTNAME`. On Vercel these came from project env + the
Neon Marketplace integration; k8s had no equivalent. The platform now pushes
`AUTH_SECRET`/`COOKIE_SECRET`/`COOKIE_SECURE`/`DATABASE_URL` as repo secrets on
a k8s deploy; this wires them into the running container.

## 3. Goals

- Deployed Works boot and serve real pages (not just `/api/health`).
- `NEXT_PUBLIC_APP_URL`/`COOKIE_DOMAIN` derived from the ingress host.
- Graceful when secrets are absent (`optional: true` on the secretRef; with
  nothing to forward, the provision step applies the Secret empty).

## 4. Approach

- `deploy_k8s.yaml`: new **Provision runtime-env secret** step (after the
  image-pull-secret step) forwards every repository secret with a non-empty
  value (`toJSON(secrets)`), except the CI and deploy-control names its
  `SKIP_RE` deny-list matches (`K8S_*`, `REGISTRY_*`, `DOCKERHUB_*`,
  `DIGITALOCEAN_*`, `GITHUB_*`, `DEPLOY_*`, `VERCEL_*`, `CLOUDFLARE_*`,
  `ACTIONS_*`, `github_token`). So `DATA_REPOSITORY` (a bare repository name
  becomes `https://github.com/<owner>/<name>`, as in the image build),
  `GH_TOKEN`, `AUTH_SECRET`, `COOKIE_*`, `DATABASE_URL`, `STRIPE_*`,
  `POLAR_*`, `NEXT_PUBLIC_*` and any other repository secret reach the
  Secret; with `K8S_INGRESS_HOST` set, `NEXT_PUBLIC_APP_URL`/`COOKIE_DOMAIN`
  derived from it are added. The first version forwarded only
  `AUTH_SECRET`/`COOKIE_SECRET`/`COOKIE_SECURE`/`DATABASE_URL`, which left out
  every other key the running app reads. The step writes each value to its own
  file in a private directory under `RUNNER_TEMP` (`umask 077`, removed when
  the step ends), builds `--from-file=KEY=<file>` args from them and applies a
  `${WORK_SLUG}-runtime-env` Secret with server-side apply. With nothing to
  forward, the Secret is still applied, empty, so the keys an earlier run
  wrote are dropped. No value is a command-line argument, so another process
  on a shared self-hosted runner cannot read it from `ps` or
  `/proc/<pid>/cmdline` (#1244; the first version
  used `--from-literal=KEY=<value>`, which put every value there). Each value
  is read with `jq -r` inside command substitution (`val="$(...)"`), which
  drops trailing newline characters: a secret that ends in a newline reaches
  the Secret without it, and one made only of newlines is left out as empty.
  The rest of the value is written to its file as `jq` printed it, with
  `printf '%s'` (no newline added). With `K8S_INGRESS_HOST` set, a repository
  secret named `NEXT_PUBLIC_APP_URL` or `COOKIE_DOMAIN` is left out, so the
  value derived from the host wins instead of kubectl refusing the duplicate
  key (#1250).
- `deployment.yaml`: container gains `envFrom: [{ secretRef: { name:
  ${WORK_SLUG}-runtime-env, optional: true } }]` (explicit `env` —
  NODE_ENV/PORT/HOSTNAME — still wins for those keys).

## 5. Acceptance criteria

- A k8s-deployed Work with `AUTH_SECRET` (+ `DATABASE_URL`) provisioned serves
  `/` with HTTP 200.
- No change when the secrets are absent (Secret applied empty, `envFrom` optional).

## 6. Status

in-progress — ships with the platform PR (ever-works) that pushes the secrets,
and propagates to the `awesome-*` website repos.
