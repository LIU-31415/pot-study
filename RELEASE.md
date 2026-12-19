# 发布与维护流程

这份文档记录 Pot Study 的改动、发版和自动更新流程，实际验证范围见第七节。

## 一、先认清几个关键位置

| 东西 | 位置 |
| --- | --- |
| 仓库 | `github.com/LIU-31415/pot-study`，主分支 `master` |
| 签名私钥 | `C:\Users\LIU\.tauri\pot-study.key` |
| 公钥 | 写在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` |
| GitHub Secret | `TAURI_PRIVATE_KEY`（CI 将其传入 `TAURI_SIGNING_PRIVATE_KEY`） |
| 本机安装 | `C:\Program Files\Pot Study` |
| 配置文件 | `%APPDATA%\com.lzc.pot-study\config.json` |
| CI 流程 | `.github/workflows/release.yml` |

**私钥只有这一份，丢了就再也发不出更新**，所有装了旧版的人只能手动重装。务必在网盘或密码管理器留备份。

## 二、日常改动

改代码 → 本地看效果 → 提交。

本地调试使用隔离配置。使用 Node.js 24 和 pnpm 9，先退出正在运行的预览版，再在仓库根目录执行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm dev:preview
```

预览版使用 `%APPDATA%\com.lzc.pot-study.preview330d8`，会跳过自动更新。请单独设置端口和热键，避免与正式版冲突。直接执行 `tauri dev` 会读取正式配置并迁移旧凭据。

### Windows 翻译窗口与内存

- 在常规设置中选择关窗后立即释放、保留 10 秒（默认）或 30 秒。保留期间，程序取消该窗口的模型请求、清空原文快照，并在隐藏的 WebView2 中重新加载空白页。再次翻译会使之前的释放计时失效。闲置到期后销毁窗口，再等一秒卸载本地语言模型。设置页等其他窗口仍会占用自己的资源。
- 启动预热仍默认关闭。开启短句预热时（默认开启），本地检测识别出至少含 120 个英文字母的英文段落后，延迟 400 毫秒在后台加载短文本模型，每个窗口至多一次。首段判定仍使用原文。只阅读长英文时可关闭这一项以减少内存开销。
- 回归时比较相同文本、相同本地服务下三档的重开耗时、保留期和释放后的进程树私有内存。覆盖关窗中断流式请求、重载中立刻翻译、旧计时到期后窗口仍可用、空白页无自动重发以及到期后冷启动。

### Windows 学习模式诊断

在预览版完全退出后，临时设置当前进程的 `POT_STUDY_DIAGNOSTICS=1` 再启动。默认关闭。只在合成文本测试期间开启，结束后退出预览版并移除该环境变量。日志目录为 `%LOCALAPPDATA%\com.lzc.pot-study.preview330d8\logs`。

- 按 `[diag]` 和进程内请求编号 `id` 查看阶段。原生端从 `dispatch` 到 `sent` 的 `elapsed_us` 包括窗口准备和发送事件，单位为微秒。首次挂载也可通过快照接收同一编号。
- 前端 `received` 为原生派发到前端接收的近似毫秒数，使用系统时钟。其余前端阶段用单调时钟，以接收时刻为零点，单位为毫秒。`detect` 到 `detected` 是语言检测，`model` 到 `reply` 是首批模型调用到首次流式回调。首次含结果的 React 更新以 `commit` 记录，完成以 `complete` 记录。两者可能先后互换。
- `boot` 字段以页面导航起点计时。预热、插件和服务初始化可能并行，耗时不能直接加总。超过两秒仍在等待的请求记录一次 `pending`，不自动重试。详细分段仅覆盖通过原生派发的学习翻译。
- 诊断仅记录编号、阶段和计时。评估默认性能时关闭诊断，避免把写日志的开销计入正式结果。

改完提交：

```
git add -A
git commit -m "fix(study): 修 xxx"
git push origin master
```

push 到 master **不会**触发构建，只有打 tag 才会发版。可以放心提交。

## 三、发版：三步

**第一步，更新 CHANGELOG。** 仓库根目录的 `CHANGELOG` 会作为 Release 正文的第一部分显示给用户。

### CHANGELOG 怎么写

不要自己发明格式，照成熟项目的写法。看两个实际例子：

**Obsidian**（分组，每条一句话，重点是「现在怎样了」）：

> ## New
> - Added **Relevance** sort option that sorts notes based on the best match for your query.
>
> ## Improvements
> - Results now appear much faster when a search matches thousands of notes.
> - The search term explanation no longer flickers and shifts the results while you type.

**EcoPaste**（中文，动词开头）：

> ### ✨ 新功能
> * 新增保存图片右键菜单
>
> ### 🐛 问题修复
> * 防止应用卡死导致历史记录丢失

所以我们这么写：

- 三组：`新功能` / `改进` / `修复`
- 每条一句话，动词开头：新增、现在可以、不再、修好了
- 写用户能感知的变化，用「之前怎样、现在怎样」的对比，不写实现
- 不用类名、字段名、配置键名，不加 commit 链接
- **不写开发过程中自己造出来又修掉的错误**——用户从没见过那个问题，写上去只会让人怀疑自己用的版本是不是坏的

写完自检一句：用户读完这条，能知道自己用的东西变在哪吗？答不上就删掉或重写。

反例（3.2.0 初稿，已被指出）：

> 修：设置窗口标题显示成 `config.study.title`。清理文案时误删了这个键

正例：

> 修：设置窗口标题显示错误

**第二步，打 tag 并推送。** tag 名就是版本号，前面加 `v`：

```
git tag v3.1.1
git push origin v3.1.1
```

**第三步，等待 Windows x64 测试、构建、签署更新包和发布完成。**

看进度：

```
gh run list --repo LIU-31415/pot-study --limit 3
gh run view <run-id> --repo LIU-31415/pot-study
```

或者直接开 `https://github.com/LIU-31415/pot-study/actions`。

跑完之后：

- `releases/tag/v3.1.1` 里有Windows x64 安装包和更新包
- `releases/tag/updater` 里的 `update.json` 会自动更新，客户端靠它判断有没有新版

## 四、版本号规则

tag 名去掉 `v` 就是版本号，CI 会自动写进 `package.json`、`tauri.conf.json` 和 `Cargo.toml`，不需要手动改。

**只能往上走，不要重复或倒退。** 客户端比较的是「远端版本 > 当前版本」，版本号没涨就不会提示更新。

**不要用 `-beta` 这类预发布后缀。** 在 semver 里 `3.1.1-beta.1` 比 `3.1.1` 小，而且用着稳定版的人也会收到 beta 提示，因为静态更新清单没有测试通道的概念。

## 五、自动更新是怎么工作的

1. 程序启动后读 `https://github.com/LIU-31415/pot-study/releases/download/updater/update.json`
2. 比对里面的 `version` 和当前程序版本
3. 更高就下载对应平台的包，用内置公钥验签
4. 验签通过才安装

`update.json` 只写入 `windows-x86_64`。构建必须生成 `.nsis.zip` 和匹配的签名。

因为程序装在 `Program Files`，自动更新时会弹一次 UAC 让你允许，这是正常的。

## 六、CI 里几个容易踩的地方

这些都踩过，改 workflow 时留意：

- `--config` 的路径相对**项目根**，不是相对 `src-tauri`。要写 `src-tauri/tauri.release.conf.json`。
- **本地手动构建 release 必须带 `--features custom-protocol`。** 不加的话程序不会内嵌前端资源，运行时去找 `devUrl`（`127.0.0.1:1420`），界面显示「拒绝连接」。CI 用的 `tauri build` 会自动加，只有手动 `cargo build` 时容易漏。
- Tauri 2 在 CI 使用 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。保留原有签名密钥，用 `bundle.createUpdaterArtifacts = "v1Compatible"` 生成 NSIS 更新包，详见[官方更新器文档](https://v2.tauri.app/plugin/updater/)。
- `tauri signer sign` 反过来，只认 `-f` 指定的文件路径，而且**必须传 `-p ""`**，否则会去等交互输入密码，在非终端环境直接挂死。
- `updater` 那个 release 要显式 `make_latest: false`，否则会抢走 Latest 标记，仓库首页显示的会是一个只含 json 的空壳。

## 七、发布前验收

从 3.2.2 的配置副本启动隔离版，检查升级、划词、截图、热键、服务凭据和历史记录。验证自动更新清单、签名、安装和重启。保留旧版本安装包与配置备份。手动触发工作流仅生成构建产物。
