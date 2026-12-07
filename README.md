# 9upper 吹水大王 — 部署手冊

## 專案結構
- `public/index.html`：投影大螢幕與手機雙介面
- `worker.js`：Cloudflare Worker 路由與 Durable Object
- `questions.js`：45 題冷知識題庫
- `wrangler.toml`：Cloudflare Worker 設定檔

## 上線前必檢警告
部署至 Cloudflare 及推送至 `main` 分支前，請務必確認 `public/index.html` 內所有 `<!-- DEV-ONLY START -->` 至 `<!-- DEV-ONLY END -->` 區塊（含 `#dev-download-bundle-btn` 按鈕）已經完全移除。

## Phase 1：建立 GitHub 倉庫
1. 建立獨立倉庫 `nine-upper`。
2. 推送本資料夾內全部檔案至 `main` 分支。

## Phase 2：Cloudflare Worker 單一部署
本遊戲為 Mode C 多人手機連線房，請以單一 Cloudflare Worker（`[assets]` + Durable Objects）部署至 Worker 網域（`nine-upper`），切勿另建 Cloudflare Pages 站點。
部署後開啟 `/api/health` 確認回傳 `{"ok":true}`。

## Phase 3：連結至雙主站破冰專區
完成部署後，請同時更新 `kyc-joshua` 與 `kyc-daniel` 兩個主站的 `#icebreaking` 遊戲卡片清單：
- 分類標籤：`派對吹水`、`手機連線`
- 標題：`🗣️ 9upper 吹水大王`
- 簡介：`大螢幕抽冷知識題目，手機密傳身份與答案畀老實人！支援 8–24 人輪流上台吹水、主審禁言卡同全民投票。`
- CTA 按鈕：`開遊戲`（背景 `#E63E7A`，白字），指向已部署嘅 `nine-upper` Worker 網址。

## Phase 4：上線驗收清單
- 確認正式版頂部導航列沒有下載部署包按鈕，且介面沒有寫死特定團契名稱。
- 電腦開房顯示 4 碼房號與 QR Code；3 部以上手機掃描後自動帶入房號入房。
- 開局密傳身份時，確認只有老實人手機收到真實答案，其餘手機絕無洩題。
- 主審諗樣於發言階段使用 `🤐 咪吹水！` 禁言卡時，全場彈出漫畫衝擊特效並跳至下一位講者。
- 全體諗樣投票後自動揭曉計分，最終顯示頒獎台與趣味獎項。
