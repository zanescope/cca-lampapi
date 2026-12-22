# LampAPI 工作台兼容目录

本仓库分发 LampAPI 工作台的签名兼容数据。客户端使用内置公钥验证[签名入口](https://raw.githubusercontent.com/zanescope/cca-lampapi/compatibility-feed/compatibility.json)，按快照中的 SHA-256 验证安装目录和语言包。

同步任务跟踪 [CCA-App-Manager 签名兼容数据](https://github.com/zanescope/CCA-App-Manager/tree/compatibility-feed)。每次变更仅提交一个新的版本目录和更新后的入口。历史目录留存供正在下载或暂时离线的客户端使用。签名私钥与管理器发行密钥独立。此仓库的兼容同步不创建安装包、标签或 GitHub Release。
