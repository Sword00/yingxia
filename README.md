# 影匣 · 多环境浏览器工作台

一台电脑跑多个彼此隔离的浏览器环境：每个环境独立 Cookie / 存储 / 指纹，各自绑一条代理、各自对齐时区语言。
Windows 10/11 绿色版，免安装、零依赖，内核随包分发。

## 下载

最新版见 [Releases](https://github.com/Sword00/yingxia/releases) 或官网页（含加速链接）。

- 加速下载：`https://gh-proxy.com/https://github.com/Sword00/yingxia/releases/download/v0.9.24/yingxia-v0.9.24.zip`
- GitHub 官方源：`https://github.com/Sword00/yingxia/releases/download/v0.9.24/yingxia-v0.9.24.zip`

当前版本 **v0.9.24**，大小 222.9 MB，SHA-256：

```
532c0fb62c9143f91e0eb15a75f105a93908fee7ddd4549bf979254ec4a770e1
```

## 版本清单

`latest.json` 供客户端检查更新使用（软件里「设置 → 软件更新」）：

```json
{ "version": "0.9.23", "url": "<GitHub 加速地址>", "urls": ["<回退地址 1>", "..."], "size": 233698402, "sha256": "...", "notes": "..." }
```

## 快速开始

1. 解压 zip 到任意目录（别放 `C:\Program Files`）
2. 双击 `FingerprintBrowser.exe`
3. 用平台账号登录；第一个登录的账号自动成为管理员
4. 新建环境 / 从平台开户 → 勾选 → 批量启动

## 说明

- 本仓库只放发布产物与版本清单，不含源码与浏览器内核
- 内核基于开源 fingerprint-chromium（Chromium 148.0.7778.215），第三方许可见安装包内 `THIRD_PARTY_NOTICES.md`