---
name: deploy-ai-gateway
description: Use when preparing GitHub Actions, server deployment, systemd, Nginx reverse proxy, or runtime environment variables for this AI gateway.
---

# Deploy AI Gateway

Use this skill when deploying `trpg-ai-gateway`.

## Deployment Shape

Recommended server paths:

- App: `/opt/trpg-ai-gateway`
- Env file: `/home/ubuntu/trpg-ai-gateway.env`
- Runtime Wiki entries: `/var/www/trpg-content/wiki/entities/entries`
- Local port: `127.0.0.1:3001`

## GitHub Actions Boundary

GitHub Actions should upload code and restart the service. Prefer not to store model API keys in GitHub Secrets. Keep model keys in `/home/ubuntu/trpg-ai-gateway.env` on the server.

## Required Environment

```bash
PORT=3001
WIKI_ENTRIES_DIR=/var/www/trpg-content/wiki/entities/entries
NPC_ROOT_DIR=/var/www/trpg-ai-gateway/shared/npcs
CHAT_MEMORY_ROOT_DIR=/var/www/trpg-ai-gateway/shared/chat-memory
AI_BASE_URL=https://api.deepseek.com
AI_MODEL=deepseek-v4-flash
DEEPSEEK_API_KEY=sk-xxx
QQ_CHATBOT_INTERNAL_TOKEN=replace-with-random-token
QQ_CHATBOT_PLAYER_MAP_FILE=/etc/trpg-ai/qq-chatbot.players.json
QQ_CHATBOT_ADMIN_QQ_IDS=123456789
```

Production NPC data is runtime content. Deploy packages should not ship `data/npcs`; set `NPC_ROOT_DIR` to a persistent shared directory instead.

## Verify

After deployment:

```bash
curl http://127.0.0.1:3001/health
systemctl status trpg-ai-gateway
```

## 剧情网关的订阅代理

仅 Codex 读取 `STORY_OPENAI_PROXY_URL`，线上 systemd 配置指向 `http://127.0.0.1:7890`。在服务器运行 `sudo story-proxy-subscription`，按提示粘贴 Clash 订阅。首次填入后服务自动启动，订阅每 24 小时刷新。命令先检查节点列表，再用不带密钥的请求检查 OpenAI 接口。

Ubuntu 使用系统用户 `trpg-story-proxy` 运行 `/usr/local/bin/mihomo`。服务文件和订阅设置命令的源文件位于 `scripts/story-proxy/`。迁移时将 `/etc/trpg-story-proxy/config.json` 作为凭证保存，目录归属 root:trpg-story-proxy、权限 0750，文件权限 0640。节点缓存位于 `/var/lib/trpg-story-proxy/`。
