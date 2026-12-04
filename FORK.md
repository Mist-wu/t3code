# 这个 fork 的说明

这是 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的个人 fork，自己开发、自己打包，日常用的就是这里打出来的 App。不向官方提 PR，只是时不时把官方的更新合进来。

## 与官方的区别

- **Gemini 语音转文字**：设置 → Voice → Transcribe with 里可以选 Gemini，填 Google AI Studio 的 API key 即可。默认模型是 `gemini-flash-lite-latest`。

## 日常开发

```bash
pnpm dev:desktop     # 开发版桌面窗口，改代码自动刷新
pnpm dev             # 或者在浏览器里开网页版
pnpm check:changed   # 提交前检查改动部分（格式、lint、类型、测试）
```

开发版的数据放在 `~/.t3/dev`，不会碰正在用的 App 的数据（`~/.t3/userdata`），两者可以同时开。

## 更新（部署）自己的 App

App 里的自动更新用不了：macOS 只接受签名一致的更新，这里打的包没有正式签名。左下角的"更新提供方"按钮只更新 Claude Code、Codex 等命令行工具，与 App 本身无关。

更新 App 的方式是在**系统自带的"终端"**里运行：

```bash
~/Code/t3code/scripts/deploy-local.sh
```

脚本会：

1. 安装依赖并打包（几分钟，这期间 App 照常可用）；
2. 打完提示"按回车替换"，**确认没有任务在跑**再按；
3. 退出旧 App，把新版放进 `/Applications`，再自动打开。

项目、线程和设置都在 `~/.t3`，替换 App 不影响。被打断的线程打开后说"继续"即可。

其他用法：

- `scripts/deploy-local.sh --skip-build`：不重新打包，直接用 `release/` 里最新的包替换。
- `scripts/deploy-local.sh --yes`：打完不等回车，直接替换。

不要在 T3 Code 里面让 agent 跑这个脚本去替换 App。退出 App 时 agent 也会被关掉，替换就做不完了。在 T3 Code 里运行时，脚本只打包，然后提示你去终端执行 `--skip-build`。

首次打开新版时，如果系统提示无法验证开发者，到"系统设置 → 隐私与安全性"点"仍要打开"。

## 跟进官方更新

```bash
git fetch upstream
git merge upstream/main     # 有冲突就解决（可以交给 agent）
pnpm check:changed
git push origin main
scripts/deploy-local.sh
```

## 回到官方版

去 https://t3.codes/download 下载官方版覆盖安装即可，数据不受影响。
