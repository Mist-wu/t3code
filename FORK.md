# 这个 fork 的说明

这是 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的个人 fork，自己开发、自己打包，日常用的就是这里打出来的 App。不向官方提 PR，只是时不时把官方的更新合进来。

## 与官方的区别

- **Gemini 语音转文字**：设置 → Voice → Transcribe with 里可以选 Gemini，填 Google AI Studio 的 API key 即可。默认模型是 `gemini-flash-lite-latest`。
  - 语言、词典（词条和别名）、移除语气词（包括"嗯""呃""啊"等中文语气词）都会生效。
  - 静音过滤：几乎没有声音的录音不会上传；Gemini 判断录音里没人说话时返回空，不会编出词典里的词。

## 日常开发

```bash
pnpm dev:desktop     # 开发版桌面窗口，改代码自动刷新
pnpm dev             # 或者在浏览器里开网页版
pnpm check:changed   # 提交前检查改动部分（格式、lint、类型、测试）
```

开发版的数据放在 `~/.t3/dev`，不会碰正在用的 App 的数据（`~/.t3/userdata`），两者可以同时开。

## 一次性设置：保留 App 权限

macOS 按代码签名来记住一个 App 的权限（麦克风、辅助功能、录屏、钥匙串等）。不签名的包每次打包签名都不同，系统会当成新 App，权限要重新授权。在终端里运行一次：

```bash
~/Code/t3code/scripts/setup-local-signing.sh
```

它会在登录钥匙串里创建一个自签名的代码签名证书 "T3 Code Local Signing"，并请你输入开机密码来信任它。之后 `deploy-local.sh` 会用这个证书给每次的新版签名，权限就能一直保留。

- 第一次换成签过名的版本时，还需要再授权一次（签名从"没签名"变成了"有证书"），之后就不用了。
- 钥匙串弹窗选"始终允许"，以后不会再问。
- 不想要了就在"钥匙串访问"里删掉这个证书；`deploy-local.sh` 找不到证书时会照常部署，只是不签名。

## 更新（部署）自己的 App

App 里的自动更新用不了：macOS 只接受签名一致的更新，这里打的包没有正式签名。左下角的"更新提供方"按钮只更新 Claude Code、Codex 等命令行工具，与 App 本身无关。

更新 App 的方式是在**系统自带的"终端"**里运行：

```bash
~/Code/t3code/scripts/deploy-local.sh
```

脚本会：

1. 安装依赖并打包（几分钟，这期间 App 照常可用）；
2. 用上面的证书签名；
3. 提示"按回车替换"，**确认没有任务在跑**再按；
4. 退出旧 App，把新版放进 `/Applications`，再自动打开。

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
