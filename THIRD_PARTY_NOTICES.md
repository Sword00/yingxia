# 第三方组件与开源许可

本软件（影匣）自身是我们写的管理程序，但**浏览器内核是第三方开源项目**。
内核原样使用、未做任何二进制修改。以下是完整链条，以及再分发时的义务。

## 内核构成

| 组件 | 版本 | 许可证 | 项目地址 |
|---|---|---|---|
| **fingerprint-chromium** | 148.0.7778.215 | BSD-3-Clause | https://github.com/adryfish/fingerprint-chromium |
| **ungoogled-chromium** | 基于 Chromium 148 | BSD-3-Clause | https://github.com/ungoogled-software/ungoogled-chromium |
| **Chromium** | 148.0.7778.215 | BSD-3-Clause + 第三方组件 | https://www.chromium.org/ |

链条关系：`Chromium` → 去谷歌化改造 `ungoogled-chromium` → 指纹补丁 `fingerprint-chromium`。

> 版本说明：150 的 canvas 伪装补丁有上游已知回归（issue #94 / #104 / #112，根因 PR #109），
> 会导致 `getImageData` / `toDataURL` 崩溃，因此随包内核回退到 148；150 的完整包备份在 `kernel-150-bak/`。

## 我们对内核做了什么

**什么都没改。**

- `kernel/` 下除我们新增的 `BUILD_INFO.json`（记录版本与 canvas 能力标记）外，其余文件与上游发布包一致
- 我们只通过**命令行参数**（`--fingerprint=`、`--timezone`、`--disable-spoofing=` 等）和**运行时 JS 注入**（`measureText` 兜底、自动填表、应用脚本）影响行为
- 不修改、不重新打包、不内嵌内核二进制

## 再分发的义务

BSD-3-Clause 允许商用、闭源分发、修改，但有三个条件：

1. **保留版权声明、许可证正文和免责声明** → 本文件 + `kernel/LICENSE`
2. **不得使用原作者名义为你的产品背书** → 不要说「官方」或「作者推荐」
3. **修改过的源码要保留原许可证声明** → 我们没有修改，这条不涉及

所以：**你可以把本软件（含内核）打包卖给客户**，只要保留上述文件、不冒充官方。

## 完整许可证正文在哪

- 本项目的 BSD-3 正文：见 `kernel/LICENSE`
- Chromium 及其数千个第三方组件的完整清单（`LICENSES.chromium.html`）随官方 Chromium 发布包分发，
  在线版本：https://chromium.googlesource.com/chromium/src/+/main/LICENSE
- 第三方组件总表：https://chromium.googlesource.com/chromium/src/+/main/third_party/

> 建议：如果要做正式对外发布，把官方发布包里的 `LICENSES.chromium.html`（约 10 MB）
> 一并放进 `kernel/` 目录，这样许可证清单就是完整的。

## 关于「源码延迟公开」

fingerprint-chromium 采用**源码延迟发布**策略：二进制先发，对应版本的源码在仓库的
[Tags](https://github.com/adryfish/fingerprint-chromium/tags) 里随后补齐（通常下个版本发布时）。

这不影响 BSD-3 的使用授权，但意味着**你无法立刻用公开源码重新构建出一模一样的二进制**。
如果你有审计需求（比如要确认指纹补丁到底做了什么），需要等对应 tag 的源码，或者自行用
ungoogled-chromium 打补丁构建。

## 本软件自身的部分

`server.js`、`lib/`、`public/`、`build/` 这些是我们写的，目前没有对外开源。
打包分发时它们属于你的私有代码，不受上述 BSD-3 约束（但它们调用的内核仍受约束）。
