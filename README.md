# 项目留档与交接

本地优先的多项目留档工具，适合手机浏览器使用，也可安装为 PWA。

- 多项目、阶段、条目管理；支持自定义字段和长文本。
- Markdown 内容展示：支持表格、列表、代码块等常见 Markdown。
- 单条目支持复制富文本或纯 Markdown；项目可导出 HTML、Markdown、JSON。
- 支持导入单项目分享包及合并全量 JSON 备份。
- 数据保存在当前浏览器 localStorage，不会自动跨设备同步。
- 新版使用 lumo_archive_v3，并自动尝试从 lumo_archive_v2 / lumo_archive_v1 迁移；旧键保留。
- Markdown 渲染依赖 marked 与 DOMPurify CDN；首次联网加载后可用，离线时以安全纯文本方式显示。
- Service Worker 缓存应用外壳；清除站点数据或更换浏览器可能导致本地记录丢失。

请定期通过“设置 → 备份所有项目 JSON”导出备份，并保存到其他位置。