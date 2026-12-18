# gety-zcode

小驴思源生态配套 · Gety 社区连接器：只读同步 ZCode 会话历史为可检索 Markdown。

## 功能

- **会话检索**：会话标题、项目目录、创建/更新时间与用户/助手对话全文，全部可全文检索（fast_text 字段：`project`、`session_id`）。
- **省预算设计**：按 `每轮最多同步会话数`（默认 30）从新到旧逐轮补齐；会话 `time_updated` 未变则跳过；分批让渡，中断不清进度。
- **零风险访问**：对会话库（`cli\db\db.sqlite`）只读直连（WAL 并发读不阻塞 ZCode 写入），永不写入；凭据与无关文件不进索引。

## 配置

| 字段 | 说明 |
| --- | --- |
| ZCode 会话库目录 | 必填；包含 `db.sqlite` 的目录（ZCode 主目录下 `cli\db`） |
| 每轮最多同步会话数 | 默认 30（1–200） |

## 开发

```sh
deno task verify     # sync + fmt + lint + check + test + build
deno task runner     # 构建并用 .env 配置跑一轮真实 poll（快照写入 dev/runs/）
```

本地试跑：复制 `.env.example` 为 `.env`，填入 `GETY_CONFIG_DB_DIR` 后 `deno task runner`。

## 发布红线

未经孙堃确认不 push、不发 npm。

## License

Apache-2.0
