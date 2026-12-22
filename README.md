# LampAPI 工作台兼容目录

[查看同步记录](https://github.com/zanescope/cca-lampapi/actions/workflows/compatibility.yml)可区分计划运行、主分支同步代码变更和手动运行。每小时第 17、47 分钟请求检查一次，实际开始时间取决于 GitHub 调度。若启动延迟，可在 Actions 页选择主分支手动运行同一工作流。并发检查串行执行，已有版本不会重复签发。

本仓库分发 LampAPI 工作台的签名兼容数据。客户端使用内置公钥验证[签名入口](https://raw.githubusercontent.com/zanescope/cca-lampapi/compatibility-feed/compatibility.json)，按快照中的 SHA-256 验证安装目录和语言包。

同步任务跟踪 [CCA-App-Manager 签名兼容数据](https://github.com/zanescope/CCA-App-Manager/tree/compatibility-feed)。每次变更仅提交一个新的版本目录和更新后的入口。历史目录留存供正在下载或暂时离线的客户端使用。签名私钥与管理器发行密钥独立。此仓库的兼容同步不创建安装包、标签或 GitHub Release。
