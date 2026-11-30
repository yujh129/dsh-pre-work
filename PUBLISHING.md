# dshmarket 推送步骤（dsh-pre-work）

本文档是把本插件发布到 dshmarket（awesome-dsh-plugin 索引 + npm / GitHub 分发）的完整操作清单。按顺序执行即可。

---

## 0. 发布前自检（每次发版都过一遍）

- [ ] `package.json` 的 `name`（`dsh-pre-work`）与 `cordis.patch.yml` 的 `id`/`name` **完全一致**
- [ ] `package.json` 的 `repository.url` 指向真实的公开仓库
- [ ] `locale/en.json`、`locale/zh.json` 均含 `meta.title` 与 `meta.description`
- [ ] `icon.svg` ≤ 256 KiB（当前约 1 KB）
- [ ] `files` 数组显式列出全部随包文件（README.zh-CN.md 已加入）
- [ ] `engines.dsh` 与 README 中“兼容性”实测版本一致（`>=0.2.2-rc.5`）
- [ ] 本地验证：`node --check lib/index.js`、`node .temp/smoke.js`、`node .temp/smoke2.js` 全过
- [ ] `npm pack --dry-run` 清单符合预期（当前 11 个文件）

## 1. 创建 GitHub 公开仓库

1. 在 GitHub 上新建**公开**仓库 `yujh129/dsh-pre-work`（仓库名与包名保持一致）。
   - 注意：本地目录名 `pre_work` 不需要改，git 推送不依赖本地目录名。
2. 初始化并推送：

```bash
git init
git add -A
git commit -m "feat: dsh-pre-work 0.1.0 — pre-step task shaping + /pre-work-model"
git branch -M main
git remote add origin https://github.com/yujh129/dsh-pre-work.git
git push -u origin main
git tag v0.1.0 && git push origin v0.1.0
```

   - `.gitignore` 已忽略 `node_modules/` 与 `.temp/`（工作区假 schemastery 桩和测试脚本不上传）。

## 2. 仓库设置

1. **Topics**：至少加 `dsh-plugin`（市场检索依赖它），建议再加 `deepseek-harness`、`agent`。
2. **About 描述**：粘贴 market-entry.yml 里 `description.zh` 的一句话。
3. 确认默认分支 `main`、LICENSE 显示为 MIT。

## 3.（可选，二选一分发路径）发布 npm

```bash
npm login
npm publish --access public
```

- 发布后 GitHub 安装方式仍然可用；`market-entry.yml` 的 `install.npm` 才能生效。
- 不想发 npm 就删掉 `market-entry.yml` 里的 `install.npm` 行，保留 `github:` 安装。

## 4. 提交 awesome-dsh-plugin 条目（核心步骤）

1. **等仓库满 24 小时**——awesome-dsh-plugin 的提交 CI 会检查仓库年龄，新仓库当天提会被拒。
2. Fork awesome-dsh-plugin 仓库，新建分支，**一个 PR 只添加一个文件**：
   - 文件路径：`data/plugins/yujh129__dsh-pre-work.yml`
   - 内容：本仓库 [data/plugins/yujh129__dsh-pre-work.yml](data/plugins/yujh129__dsh-pre-work.yml) 原样复制
3. PR 要求（对照 Demand.md）：
   - 字段为 `url` / `name` / `category: workflow` / `description.en` / `description.zh`
   - `url` 与仓库地址完全一致
   - `description` 只写功能，不写营销词
4. 提交 PR，等待 CI 与维护者审核。

## 5.（可选）market-entry.yml

`market-entry.yml` 是 dshmarket 的完整市场条目模板（含 tags/compatibility/install 双通道）。如果市场侧要求提交完整条目，把它随仓库一起推送即可（已在包内）。

## 6. 版本更新流程

1. 改 `package.json` `version`（同步 `market-entry.yml` 的 `version`）
2. 跑第 0 节自检 → `npm pack`
3. `git commit -m "chore: release vX.Y.Z" && git tag vX.Y.Z && git push origin main --tags`
4. **创建 GitHub Release（tgz 只出现在 Release，不出现在代码页）**：
   - `*.tgz` 已被 `.gitignore` 排除，仓库代码页不会出现 tarball
   - Release 描述预写在 `.temp/release-vX.Y.Z.md`，创建时直接引用
   - 命令行（推荐）：
     `gh release create vX.Y.Z dsh-pre-work-X.Y.Z.tgz --title "dsh-pre-work vX.Y.Z" --notes-file .temp/release-vX.Y.Z.md`
   - 或网页：Releases → Draft a new release → 选 tag → 粘贴 `.temp/release-vX.Y.Z.md` 内容 → 拖入 tgz → Publish
5. 若已发 npm：`npm publish`
6. awesome-dsh-plugin 条目通常无需更新（字段里没有版本），除非 category/description 变化

## 7. 本机 DSH 安装（发布后）

```bash
# 经插件管理器（推荐）：DSH 内 plugin_manager install_bundle 指向 tgz 或 npm 包名
# 或直接 npm：
npm install dsh-pre-work   # （发 npm 后）
npm install github:yujh129/dsh-pre-work
```

安装后插件自动经 `cordis.patch.yml` 注册，Config 区出现 “dsh-pre-work” 行即成功。
