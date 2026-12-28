# Changelog

## [1.19.0](https://github.com/gbudjeakp/burstgrid/compare/v1.18.0...v1.19.0) (2026-12-28)


### Features

* Rust worker agent (opt-in) ([#72](https://github.com/gbudjeakp/burstgrid/issues/72)) ([281e036](https://github.com/gbudjeakp/burstgrid/commit/281e0364ab999a1493d8cd89a689f36aaca69b5c))

## [1.18.0](https://github.com/gbudjeakp/burstgrid/compare/v1.17.0...v1.18.0) (2026-12-27)


### Features

* boot-test arm64 VM images in QEMU where there is no KVM ([#71](https://github.com/gbudjeakp/burstgrid/issues/71)) ([95164d5](https://github.com/gbudjeakp/burstgrid/commit/95164d565fb08a2bf3e899488958e38913f3806a))


### Bug Fixes

* publish arm64 VM images even though hosted arm64 runners have no KVM ([#69](https://github.com/gbudjeakp/burstgrid/issues/69)) ([c884fdf](https://github.com/gbudjeakp/burstgrid/commit/c884fdf2e1cb5188cb6442f05e613b0a17773ed3))

## [1.17.0](https://github.com/gbudjeakp/burstgrid/compare/v1.16.0...v1.17.0) (2026-12-27)


### Features

* multi-replica scheduler, just-in-time runners and instant scale-up ([#66](https://github.com/gbudjeakp/burstgrid/issues/66)) ([bbfedba](https://github.com/gbudjeakp/burstgrid/commit/bbfedba85c948dc4160711474f65a4ecd645c11d))
* one-command setup, size=auto, SSH debugging, host-local cache, workers outside AWS ([#68](https://github.com/gbudjeakp/burstgrid/issues/68)) ([b208c2c](https://github.com/gbudjeakp/burstgrid/commit/b208c2c22397d5d16fb401a68803a3069b006366))

## [1.16.0](https://github.com/gbudjeakp/burstgrid/compare/v1.15.2...v1.16.0) (2026-12-04)


### Features

* HA-only scheduler, secure ingress, vector bin packing, one-command setup ([#62](https://github.com/gbudjeakp/burstgrid/issues/62)) ([22ed9ec](https://github.com/gbudjeakp/burstgrid/commit/22ed9ecbe354089b3938a55b72ecd1cec5461bcc))

## [1.15.2](https://github.com/gbudjeakp/burstgrid/compare/v1.15.1...v1.15.2) (2026-12-01)


### Bug Fixes

* resolve dependency security vulnerabilities ([b85aced](https://github.com/gbudjeakp/burstgrid/commit/b85aced75062d5c82ed57e4933cea8f24c531356))
* tag dev-aws.ts's worker launch template so instances are identifiable ([#60](https://github.com/gbudjeakp/burstgrid/issues/60)) ([1625206](https://github.com/gbudjeakp/burstgrid/commit/1625206c622bea40f1d000f2c2aaf05dd6e16190))

## [1.15.1](https://github.com/gbudjeakp/burstgrid/compare/v1.15.0...v1.15.1) (2026-10-09)


### Bug Fixes

* dev-aws.ts idempotency check and fleet override ([#59](https://github.com/gbudjeakp/burstgrid/issues/59)) ([4719af2](https://github.com/gbudjeakp/burstgrid/commit/4719af2531f9c60b326fbcaf2640b90b3e7f8647))
* wire launch template + subnets into the scheduler env in dev-aws.ts ([#57](https://github.com/gbudjeakp/burstgrid/issues/57)) ([ac1217e](https://github.com/gbudjeakp/burstgrid/commit/ac1217e7f0a28cc673b00c90dd90b952d688f36c))

## [1.15.0](https://github.com/gbudjeakp/burstgrid/compare/v1.14.0...v1.15.0) (2026-10-02)


### Features

* one-command local AWS dev environment with hot reload ([#55](https://github.com/gbudjeakp/burstgrid/issues/55)) ([c841069](https://github.com/gbudjeakp/burstgrid/commit/c84106970aab62ce65138930d3087eb7b19931f9))

## [1.14.0](https://github.com/gbudjeakp/burstgrid/compare/v1.13.0...v1.14.0) (2026-10-02)


### Features

* GitHub API rate-limit metrics and quota-aware retry ([#53](https://github.com/gbudjeakp/burstgrid/issues/53)) ([5bd1cd4](https://github.com/gbudjeakp/burstgrid/commit/5bd1cd409430010282c9996e7f7f9c011f64dbef))
* react to EC2 rebalance recommendations as an automatic failsafe ([370c524](https://github.com/gbudjeakp/burstgrid/commit/370c5241ad681e4238e46ecaf53f3ccf4a5f30a2))
* react to EC2 rebalance recommendations as an automatic failsafe ([54988e5](https://github.com/gbudjeakp/burstgrid/commit/54988e53163c5b9d5105b4f040047b94255b2b4a))

## [1.13.0](https://github.com/gbudjeakp/burstgrid/compare/v1.12.0...v1.13.0) (2026-10-02)


### Features

* add burstgrid:family shape-matrix axis (compute/general/memory) ([f052704](https://github.com/gbudjeakp/burstgrid/commit/f052704bfa71d7ea7508ee434443e0b14ffae12b))
* alert on the scheduler itself being down, not just symptoms ([6ac1986](https://github.com/gbudjeakp/burstgrid/commit/6ac1986b65aa25c55184d6d8c3a2108df5bba8d4))
* harden VM secret delivery and cap spot blast radius ([772e65a](https://github.com/gbudjeakp/burstgrid/commit/772e65ab18abb7ea153afc91dfacc6faa654bfec))
* opt-in scheduler HA (ALB + self-healing ASG) ([3887aa1](https://github.com/gbudjeakp/burstgrid/commit/3887aa1116f409ede566bfec99917c7e140b85ef))


### Bug Fixes

* centralize spot interruption handling in scheduler ([e84769f](https://github.com/gbudjeakp/burstgrid/commit/e84769f863b5eef30158adcc9c8152db4e1c0ca1))
* tflint coalesce() errors in main.tf ([32e6d61](https://github.com/gbudjeakp/burstgrid/commit/32e6d614d71da494505d34e0a5f1d98c55dacd91))

## [1.12.0](https://github.com/gbudjeakp/burstgrid/compare/v1.11.0...v1.12.0) (2026-09-08)


### Features

* extend OTel log shipping to backends, worker agent, and github probe/circuit-breaker ([8ff5989](https://github.com/gbudjeakp/burstgrid/commit/8ff598914ecc53d8bb8bd1bbd1df338b759956c5))
* optional SSH debug access into microVMs ([dc44758](https://github.com/gbudjeakp/burstgrid/commit/dc447587b0ea8f411fba65d9e41e11208f944417))
* per-VM CPU/memory gauges + host system log shipping ([03bf5c9](https://github.com/gbudjeakp/burstgrid/commit/03bf5c9ee4ff1c9b34fd7c26ac43c1fbd2d3744d))
* ship microVM console output as OTel logs, fix worker telemetry init ([dd054d6](https://github.com/gbudjeakp/burstgrid/commit/dd054d6e4f2253b0447a057f32f742120c8ba33f))
* ship microVM console output as OTel logs, fix worker telemetry init ([e7b77a0](https://github.com/gbudjeakp/burstgrid/commit/e7b77a0e1002bcd19ac3698733df9a3f017a5980))
* ship scheduler/queue/router/pool/reconciler/autoscaler logs to OTel ([6293d1c](https://github.com/gbudjeakp/burstgrid/commit/6293d1cb2d9141fe2a32c22318b001084745b629))


### Bug Fixes

* recover SSH debug access commit that GitHub silently dropped ([2c05da7](https://github.com/gbudjeakp/burstgrid/commit/2c05da78479208a43e1ae93f5f25db629914c132))

## [1.11.0](https://github.com/gbudjeakp/burstgrid/compare/v1.10.0...v1.11.0) (2026-09-08)


### Features

* Karpenter-style autoscaler disruption budgets + baked worker AMI option ([8335acf](https://github.com/gbudjeakp/burstgrid/commit/8335acff3205f0d1e3ba4b6dc3af354f3c32ddb6))
* Karpenter-style autoscaler disruption budgets + baked worker AMI option ([d7c5883](https://github.com/gbudjeakp/burstgrid/commit/d7c5883f530f60fe0127f41898af00a8da6129b8))
* run Firecracker through jailer (chroot + uid/gid drop) ([917e9a9](https://github.com/gbudjeakp/burstgrid/commit/917e9a90ce6245f8766e6f950628479e42b9ef66))
* run Firecracker through jailer (chroot + uid/gid drop) ([0ddb7a6](https://github.com/gbudjeakp/burstgrid/commit/0ddb7a695010408e190d1872723f6b6323cee4df))

## [1.10.0](https://github.com/gbudjeakp/burstgrid/compare/v1.9.0...v1.10.0) (2026-08-31)


### Features

* setup: full 6-step bootstrap output (vCPU quota, rootfs S3 keys, `burstgrid init`, webhook registration)
* setup: add ubuntu-docker rootfs (16G) as first-class step alongside standard 4G rootfs
* docs: update setup snippet and flow description to match new 6-step workflow


### Bug Fixes

* vm-init: write /etc/hosts + bring up loopback (fix `getaddrinfo ENOTFOUND localhost` — bug #13)
* vm-init: increase default rootfs size 2G→4G (fix Node.js tool cache ENOSPC — bug #12)
* vm-init: `--iptables=false` for dockerd + manual MASQUERADE rule (fix missing `iptable_raw` kernel module — bug #11)
* vm-init: switch to iptables-legacy before dockerd (fix nftables not in Firecracker kernel — bug #11)
* vm-init: move PATH export to top of script (fix Docker never found — bug #10)
* worker: raise `STALE_TIMEOUT_MS` 30s→120s; add 10s AbortController timeout to `post()` (fix worker deregistration under event loop saturation)
* worker: add 10s fetch timeout to scheduler `post()` calls so stale requests cannot pile up
* s3: upload rootfs to `rootfs-arm64.img.gz` key (was `rootfs-aarch64.img.gz`); userdata downloads by LABEL_ARCH not uname -m
* terraform: add `s3:PutObject` + `s3:ListBucket` to worker IAM role


### Features

* dynamic bin-packing autoscaler — vCPU-demand-based scale-up ([d3133d3](https://github.com/gbudjeakp/burstgrid/commit/d3133d3e48022f1dab2e29e262a6923c1518e8ec))
* setup: full 6-step bootstrap output (vCPU quota, rootfs S3 keys, `burstgrid init`, webhook registration)
* setup: add ubuntu-docker rootfs (16G) as first-class step alongside standard 4G rootfs
* docs: update setup snippet and flow description to match new 6-step workflow


### Bug Fixes

* vm-init: write /etc/hosts + bring up loopback (fix `getaddrinfo ENOTFOUND localhost` — bug #13)
* vm-init: increase default rootfs size 2G→4G (fix Node.js tool cache ENOSPC — bug #12)
* vm-init: `--iptables=false` for dockerd + manual MASQUERADE rule (fix missing `iptable_raw` kernel module — bug #11)
* vm-init: switch to iptables-legacy before dockerd (fix nftables not in Firecracker kernel — bug #11)
* vm-init: move PATH export to top of script (fix Docker never found — bug #10)
* worker: raise `STALE_TIMEOUT_MS` 30s→120s; add 10s AbortController timeout to `post()` (fix worker deregistration under event loop saturation)
* worker: add 10s fetch timeout to scheduler `post()` calls so stale requests cannot pile up
* s3: upload rootfs to `rootfs-arm64.img.gz` key (was `rootfs-aarch64.img.gz`); userdata downloads by LABEL_ARCH not uname -m
* terraform: add `s3:PutObject` + `s3:ListBucket` to worker IAM role

## [1.9.0](https://github.com/gbudjeakp/burstgrid/compare/v1.8.0...v1.9.0) (2026-08-29)


### Features

* add burstgrid CLI dispatcher with init and validate subcommands ([7574eb8](https://github.com/gbudjeakp/burstgrid/commit/7574eb82588feb79d19a722c0b9df17d99ea5e88))


### Bug Fixes

* pass --work to runner config.sh for per-slot work dir isolation ([2f50947](https://github.com/gbudjeakp/burstgrid/commit/2f509475b1f5c831c141ff0e37852811f7967e9b))

## [1.8.0](https://github.com/gbudjeakp/burstgrid/compare/v1.7.3...v1.8.0) (2026-08-29)


### Features

* add burstgrid init command to scaffold config from AWS ([#32](https://github.com/gbudjeakp/burstgrid/issues/32)) ([45de022](https://github.com/gbudjeakp/burstgrid/commit/45de02290df7479e0f742c80956323ca2b5ae653))
* autoscaler scale-down — terminate idle EC2 workers ([#33](https://github.com/gbudjeakp/burstgrid/issues/33)) ([1e5529b](https://github.com/gbudjeakp/burstgrid/commit/1e5529b4a19ac00f8c43530411f24fbe38851715))

## [1.7.3](https://github.com/gbudjeakp/burstgrid/compare/v1.7.2...v1.7.3) (2026-08-29)


### Bug Fixes

* speed up job pickup by probing all active runs immediately on webhook receipt; lower fallback reconciler interval from 60 s to 15 s ([07b22bc](https://github.com/gbudjeakp/burstgrid/commit/07b22bc))
* isolate runner work directory per slot index to prevent concurrent action-download races ([07b22bc](https://github.com/gbudjeakp/burstgrid/commit/07b22bc))

## [1.7.2](https://github.com/gbudjeakp/burstgrid/compare/v1.7.1...v1.7.2) (2026-08-29)


### Bug Fixes

* unmark provisioned state on any terminal job status to prevent 30-min stalls ([1dac963](https://github.com/gbudjeakp/burstgrid/commit/1dac96380baf2d29ef59b88e5fdf34196874d665))

## [1.7.1](https://github.com/gbudjeakp/burstgrid/compare/v1.7.0...v1.7.1) (2026-08-29)


### Bug Fixes

* unmark provisioned state on runner failure so reconciler retries immediately ([95e7f9e](https://github.com/gbudjeakp/burstgrid/commit/95e7f9e))
* schedule follow-up probe when per-run lock is held to prevent sibling job starvation ([f241637](https://github.com/gbudjeakp/burstgrid/commit/f241637))

## [1.7.0](https://github.com/gbudjeakp/burstgrid/compare/v1.6.2...v1.7.0) (2026-08-29)


### Features

* GitHub-native job reconciliation for self-hosted runners ([f2c1ada](https://github.com/gbudjeakp/burstgrid/commit/f2c1adab942c2944b6ae8c05b2ee5e9d7c188d97))
* GitHub-native job reconciliation for self-hosted runners ([068ae2d](https://github.com/gbudjeakp/burstgrid/commit/068ae2dba28cf1019ecfd781def42bbd28818bcd))

## [1.6.2](https://github.com/gbudjeakp/burstgrid/compare/v1.6.1...v1.6.2) (2026-08-29)


### Bug Fixes

* **terraform:** escape bash default ${VAR:-fallback} in .tpl; add slot+agent tests ([4936e44](https://github.com/gbudjeakp/burstgrid/commit/4936e440873fd6c7a72546cf7f5da1fcb33ad1a1))
* **tests:** fix agent test duplicate symbol ([8a18034](https://github.com/gbudjeakp/burstgrid/commit/8a1803423e3fd29bd84c0199f4b90a2de15070ea))
* **tests:** fix TS errors — ConstructorParameters and spy cast ([4942cf6](https://github.com/gbudjeakp/burstgrid/commit/4942cf630b46f1102c54143dc4838b338f0179c8))
* **tests:** use wait() for rejection in slot process mode test ([2c614f3](https://github.com/gbudjeakp/burstgrid/commit/2c614f3a9e7e8205bf605ba0ec4abd0ff2361412))
* **worker:** per-slot runner directory isolation ([168b3c0](https://github.com/gbudjeakp/burstgrid/commit/168b3c025665059fcfc03aac99d1f0e69967aabf))
* **worker:** per-slot runner directory isolation ([1429f3f](https://github.com/gbudjeakp/burstgrid/commit/1429f3f356c4e1d1d9d0867a56e1afa00985bb23))

## [1.6.1](https://github.com/gbudjeakp/burstgrid/compare/v1.6.0...v1.6.1) (2026-08-29)


### Bug Fixes

* **worker:** dynamic RUNNER_REPO_URL + clean stale runner state ([be8d722](https://github.com/gbudjeakp/burstgrid/commit/be8d722311b76fd32d6ee4a0c922cbaa025d704e))
* **worker:** dynamic RUNNER_REPO_URL; clean stale runner state ([459af76](https://github.com/gbudjeakp/burstgrid/commit/459af7660b6e433ccbffa4408aa079f04cd7c249))

## [1.6.0](https://github.com/gbudjeakp/burstgrid/compare/v1.5.3...v1.6.0) (2026-08-29)


### Features

* **ci:** fix sudo prem ([c49224a](https://github.com/gbudjeakp/burstgrid/commit/c49224a6b178854945ce46d363d5c170e10ea06b))
* **ci:** fix sudo prem ([917d5e2](https://github.com/gbudjeakp/burstgrid/commit/917d5e2b04a1394dbcd405b9f72600f4d24477bc))

## [1.5.3](https://github.com/gbudjeakp/burstgrid/compare/v1.5.2...v1.5.3) (2026-08-29)


### Bug Fixes

* **autoscaler:** spot → on-demand fallback; 2xlarge fleet uses m6g.4x… ([6ddf641](https://github.com/gbudjeakp/burstgrid/commit/6ddf641de1f016791ba727942e5a22da8b205ebd))
* **autoscaler:** spot → on-demand fallback; 2xlarge fleet uses m6g.4xlarge ([26e900e](https://github.com/gbudjeakp/burstgrid/commit/26e900efdfac3f08b9ff537447ad8c8068d22e0c))

## [1.5.2](https://github.com/gbudjeakp/burstgrid/compare/v1.5.1...v1.5.2) (2026-08-28)


### Bug Fixes

* **ci:** update spot test fixture to real EventBridge format; terraform fmt ([90973e4](https://github.com/gbudjeakp/burstgrid/commit/90973e425970a1dbe0ae50945f77ccb99e49a7a8))
* resolve 7 bugs found during live load-test run ([bef8ebf](https://github.com/gbudjeakp/burstgrid/commit/bef8ebf9c43d20ee48d5d85cbecdc50cab2a9dde))

## [1.5.1](https://github.com/gbudjeakp/burstgrid/compare/v1.5.0...v1.5.1) (2026-08-28)


### Bug Fixes

* **build:** bundle all deps for standalone EC2 deployment ([154c017](https://github.com/gbudjeakp/burstgrid/commit/154c01760e627297659c871ac28d27a58214076d))
* **deploy:** fix 28 bugs found during live load-test setup ([b627f3d](https://github.com/gbudjeakp/burstgrid/commit/b627f3d2829eb8759d667eea9859bb5b70601082))

## [1.5.0](https://github.com/gbudjeakp/burstgrid/compare/v1.4.0...v1.5.0) (2026-08-28)


### Features

* Grafana dashboard, changelog link, make demo ([662a860](https://github.com/gbudjeakp/burstgrid/commit/662a8601c088dff1d3a93254d737c748c9ac7e25))
* Grafana dashboard, changelog link, make demo ([966df7b](https://github.com/gbudjeakp/burstgrid/commit/966df7be041b854118c2fd3afb27be67bc8eaf18))

## [1.4.0](https://github.com/gbudjeakp/burstgrid/compare/v1.3.0...v1.4.0) (2026-08-27)


### Features

* health/readiness endpoints, worker health server, autoscaler pending-launch guard ([af49a3b](https://github.com/gbudjeakp/burstgrid/commit/af49a3b14938aa1f59d7c1a82d9d7d128f6346f2))

## [1.3.0](https://github.com/gbudjeakp/burstgrid/compare/v1.2.0...v1.3.0) (2026-08-27)


### Features

* **reliability:** watchdog, graceful drain, config validation, on-de… ([d5aec43](https://github.com/gbudjeakp/burstgrid/commit/d5aec4320efb5d4606730406158e5e047c7b7de2))
* **reliability:** watchdog, graceful drain, config validation, on-demand EC2 ([60f7c38](https://github.com/gbudjeakp/burstgrid/commit/60f7c3838c3a6ab5cd65a5e65ff2b70e9480d7c9))

## [1.2.0](https://github.com/gbudjeakp/burstgrid/compare/v1.1.0...v1.2.0) (2026-08-27)


### Features

* **observability:** job-level OTel metrics, DynamoDB lifecycle write… ([9f3e7f4](https://github.com/gbudjeakp/burstgrid/commit/9f3e7f49233036c5333919bfc79146f8d2c0ab2c))
* **observability:** job-level OTel metrics, DynamoDB lifecycle writes, and traces ([62b4146](https://github.com/gbudjeakp/burstgrid/commit/62b41464e8ea726c6b615bec6377c42290d7753c))

## [1.1.0](https://github.com/gbudjeakp/burstgrid/compare/v1.0.0...v1.1.0) (2026-08-26)


### Features

* VM_BOOT_TARGET_MS contract; simulate models boot latency; update hero copy ([27d6b18](https://github.com/gbudjeakp/burstgrid/commit/27d6b180fad369b7abccf264212e8a7a76f5caf1))

## 1.0.0 (2026-08-26)


### Features

* Docker registry pull-through cache for VMs ([2d90001](https://github.com/gbudjeakp/burstgrid/commit/2d90001718da99585bbb669fd05d9c5ecfa8cd11))
* **gpu-ai:** GPU/AI workload tier with pre-baked AMI support ([8b1cc7d](https://github.com/gbudjeakp/burstgrid/commit/8b1cc7d11ae83d156f997c0ef98c2ff26e3f8031))
* GPU/bare-metal routing, large VM sizes, image labels, registry cache, local dev stack ([aebde9e](https://github.com/gbudjeakp/burstgrid/commit/aebde9e1747c653135388155b4cc2fb66b59a62c))
* GPU/bare-metal routing, large VM sizes, image labels, simulate mode ([bc9b39a](https://github.com/gbudjeakp/burstgrid/commit/bc9b39a23984ab17ac5aacb477f6bea84751010f))
* GpuAmiProfile.dockerEnabled, prePulledImages, env fields ([ed31f16](https://github.com/gbudjeakp/burstgrid/commit/ed31f1653287e24c1f2022f367cc042e34a04be1))
* **images:** explicit rootfs image catalog in config ([e61d68c](https://github.com/gbudjeakp/burstgrid/commit/e61d68cdcdc79c00b69b0ca8bd71b4116935fc0a))
* optional Redis, SQS, and DynamoDB backends ([f726db5](https://github.com/gbudjeakp/burstgrid/commit/f726db54ae7ce7fbe1685e5499878faa0d7857b4))
* **rootfs:** image build toolchain + self-documenting catalog ([28981f6](https://github.com/gbudjeakp/burstgrid/commit/28981f613085552c2ded26f3a02313a15fa7eb61))


### Bug Fixes

* **ci:** remove dependency-review job (requires Dependency graph) ([b2ecf7a](https://github.com/gbudjeakp/burstgrid/commit/b2ecf7a10823e69fe8e9b2ab757c24ed2e456df7))
* **ci:** remove duplicate pnpm version — read from packageManager ([09056fd](https://github.com/gbudjeakp/burstgrid/commit/09056fdffa67d7c1d0dc3694b7c2e9a7dc0251ff))
* **docs:** change sidebar nav element to div ([dcc176a](https://github.com/gbudjeakp/burstgrid/commit/dcc176a7f59b8350f36485093b1101ffb0002c5a))
* **docs:** remove double border on how-it-works section ([c342699](https://github.com/gbudjeakp/burstgrid/commit/c342699cef07ac002eda2bec673f41966ae4979e))
* **docs:** sidebar nav inheriting global nav styles ([8bc8bd9](https://github.com/gbudjeakp/burstgrid/commit/8bc8bd961ef3da87caad1fb026ff273e6a80af57))
* GpuAI missing from TIER_PRIORITY — gpu jobs would crash queue on enqueue ([ed31f16](https://github.com/gbudjeakp/burstgrid/commit/ed31f1653287e24c1f2022f367cc042e34a04be1))
* registry pull-through cache TTL and GC ([5bc0def](https://github.com/gbudjeakp/burstgrid/commit/5bc0def96986e191ec9c128fdb91e12d73dd9c44))
* **security:** resolve all moderate+ audit CVEs ([44b0279](https://github.com/gbudjeakp/burstgrid/commit/44b02795b1b5790f032f09b5ab3266ced33f671b))
