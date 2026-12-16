# v2 发布流程（dashscope-sdk-official）

v2 发布走 **GitHub Actions Trusted Publishing（OIDC）stage-only** 主路径：CI 暂存到 npm，维护者人工 2FA 批准后才公开。本地 `publish-npm.cjs` 仅作 CI 不可用时的应急 fallback，**同一版本不得既走 CI stage 又本地直发**。

## 前置条件

- G2 真实冒烟证据已登记（`test/contracts/README.md`），公开 beta 需维护者明确授权。
- `package-lock.json` 的 `resolved` URL 必须指向公网 `registry.npmjs.org`：在内网镜像环境生成的 lock 会让 GitHub runner 的 `npm ci` 失败（EALLOWREMOTE/ETIMEDOUT）；修复时只重写 host，版本与 integrity 不变，并用干净 `npm ci` 验证。
- `lib/` 不入库；`prepublishOnly` 在发布当次执行 `npm run build`，产物以发布当次构建为准。
- Trusted Publisher 连接绑定本仓库 `.github/workflows/release.yml`（stage-only，两个 Allowed actions 均不勾）；连接创建后不可编辑，改勾选须删除重建。

## 步骤

1. **版本与 CHANGELOG**：`package.json` / `package-lock.json` 的 `version` 与目标 tag 一致（semver，无 `v` 前缀）；`CHANGELOG.md` 对应版本小节写明实际交付能力与参照 Python tag，首个 v2 Release 的迁移与兼容边界手写在该小节（v2 与 1.x 无共同祖先，不依赖自动对比 notes）。
2. **本地门禁**（全部通过）：

   ```bash
   npm run lint && npm run typecheck && npm run build && npm test
   npm run verify:artifact   # 真实 tarball 干净消费者验证
   ```

3. **提交与推送**（按显式路径暂存，不 `git add -A`；推送需维护者确认）：

   ```bash
   git add package.json package-lock.json CHANGELOG.md <本次代码改动...>
   git commit -m "chore(release): dashscope-sdk-official vX.Y.Z"
   git push origin main
   ```

4. **附注标签**（tag 名带 `v` 前缀）：

   ```bash
   git tag -a vX.Y.Z -m "dashscope-sdk-official vX.Y.Z"
   git push origin vX.Y.Z
   ```

5. **CI 暂存**：推 tag 触发 `release.yml`。`npm-stage` job 依次校验 tag↔版本一致、**tag 提交属于 v2 主线历史**（1.x 归档 tag 误推会在此失败）、lint/typecheck/build/test，然后经 OIDC `npm stage publish` 暂存；预发布版本（含 `-`）显式 `--tag next`，稳定版 `latest`。`github-release` job 取 CHANGELOG 对应小节建 GitHub Release（预发布标记 prerelease）。

## 维护者批准（人工 2FA，不可自动化）

`npm stage` 子命令不支持 OIDC，须交互式认证；本机默认 registry 是内网镜像，**所有命令显式带 registry**：

```bash
npm stage list dashscope-sdk-official --registry https://registry.npmjs.org/   # 取 stage-id
npm stage view <stage-id> --registry https://registry.npmjs.org/               # 核对包名/版本/tag/摘要
npm stage approve <stage-id> --registry https://registry.npmjs.org/            # 批准后公开
```

- 报 E401 先 `npm login --registry https://registry.npmjs.org/`（浏览器 passkey）。
- Security Key 无 6 位 TOTP：不传 `--otp`，按命令打印的浏览器授权链接完成批准，**进程保持挂起**直到完成。
- 废弃暂存版本：`npm stage reject <stage-id>`；npmjs.com 包页 staged publishes 批准等价备用。

## 发布后核验

```bash
npm view dashscope-sdk-official version dist-tags --registry https://registry.npmjs.org/
```

- 传播有数分钟延迟，期间查到旧版本不等于失败。
- beta 批准后：`next` 指向候选、`latest` 仍为 1.x、`@1` 可安装；三者分别验证。
- 内网镜像 anpm 对本包有 24h delayed-availability buffer，公网发布后内网短期内仍显示旧版属平台策略。
- `latest` 切换到 v2 是独立审批门（G3），不随 beta 发布发生。

## 回退次序

私有候选撤回制品 → 未批准候选 `npm stage reject` → 公开 beta 回退或移除 `next` → 稳定版误切恢复上次验证过的 `latest`。不复用已发布版本号；已安装坏版本通知显式换版。所有远端改动与发版均由维护者明确授权。

## 应急 fallback（仅 CI 不可用）

仓库根目录执行 `node .qoder/skills/release-tag-npm/publish-npm.cjs`：从根目录 `.env`（已 gitignore）读 `PUBLISH_TOKEN`，临时 userconfig 锁定 `https://registry.npmjs.org`，不改写全局 `~/.npmrc`。新建 granular token 无 bypass-2FA 选项，直发返回 EOTP 或浏览器授权链接，进程须挂起至批准完成；bypass-2FA 旧 token 2027-02-28 失效。token 绝不提交进 Git。