# 黄金9999 × 伦敦金 实时价差对比网站

基于融通金实时公开行情通道（`https://i.jzj9999.com/quoteh5`），实时对比 **黄金9999 销售价（元/克）** 与 **伦敦金销售价（按实时美元兑人民币汇率及金衡盎司换算为元/克）**。

## 核心功能

- **实时双价与价差对比**：后端单连接拉取上游行情并广播至所有访客，秒级推送黄金9999销售价、伦敦金折合人民币销售价、实时价差及溢价率。
- **汇率口径切换**：支持同源 `USDCNH` 实时 **销售汇率（默认）/ 最新汇率 / 中间汇率** 一键切换，所有指标与图表即时重算。
- **本地 SQLite 历史记录与双走势图**：自动保存运行期间逐秒行情到 `data/history.db`，支持 5分钟 / 30分钟 / 2小时 / 24小时 / 全部 范围查看及导出 CSV。
- **换算明细与模拟计算器**：透明展示换算公式（`1 金衡盎司 = 31.1034768 克`），支持自定义价格、汇率、克重和盈亏平衡汇率测算。
- **自定义阈值告警**：支持价差、溢价率、黄金9999/伦敦金价格阈值监控，带 Web Audio 提示音、浏览器通知和触发记录。

---

## 本地启动

```bash
cd /Users/dl/.gemini/antigravity/scratch/gold-price-compare
pip install -r requirements.txt
python3 server.py
```

默认访问地址：`http://127.0.0.1:8765`（同 Wi-Fi 分享可用 `HOST=0.0.0.0 python3 server.py`）。

---

## 云端部署指南

### 方式 A：轻量云服务器 / VPS（Docker Compose 一键部署，推荐国内节点）

国内云服务器（阿里云 / 腾讯云轻量应用服务器）连接上游行情延迟最低、最稳定：

1. 将本项目目录上传到服务器（或通过 Git 克隆）。
2. 在项目目录运行：
   ```bash
   docker compose up -d --build
   ```
3. 在服务器安全组放行 `8765` 端口后，即可通过 `http://<服务器公网IP>:8765` 访问。
4. （推荐）如需绑定域名与 HTTPS（浏览器桌面通知在公网域名下需要 HTTPS），可参考 [nginx.conf.example](nginx.conf.example) 配置 Nginx 反向代理（已包含 `/ws` WebSocket 转发配置）并配合 `certbot` 申请免费 SSL 证书。

### 方式 B：PaaS 托管平台（Render / Railway / Fly.io，免运维、自带 HTTPS）

1. 将本项目推送到你的 GitHub 仓库。
2. **Render**：新建 **Blueprint** 或 **Web Service**，选择该仓库，平台会自动识别 `render.yaml` / `Dockerfile` 完成构建并分配免费 `https://xxx.onrender.com` 网址。
   - 注：Render 免费实例无访问 15 分钟后会休眠且重启后临时磁盘会清空；如需 24 小时持续记录历史数据，可升级入门套餐并挂载 Persistent Disk 到 `/app/data`。
3. **Railway**：点击 `New Project → Deploy from GitHub repo`，选择仓库自动按 `Dockerfile` 部署，并在 `Settings → Networking` 生成公网域名（可挂载 Volume 到 `/app/data` 持久保存历史记录）。
4. **Fly.io**：在项目目录执行 `fly launch`，按提示创建应用与 Volume 挂载至 `/app/data` 即可。

## 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | 本地 `127.0.0.1`；设置 `PORT` 时默认 `0.0.0.0` | 监听网卡地址 |
| `PORT` | `8765` | 监听端口 |
| `DB_PATH` | `./data/history.db` | SQLite 历史数据库文件路径 |
| `TZ` | 系统默认（Docker 内已设为 `Asia/Shanghai`） | 服务端日志与导出 CSV 时区 |
