# semi-automatty

サーバー移行やDBマイグレーションなど、手順書に沿ったコマンド実行を**半自動化**するWebアプリケーションです。

事前に登録したコマンド手順書を1つずつターミナルに流し込み、オペレーターが内容を確認してから実行（Enter）するフローを提供します。完全自動化では怖い本番作業を、安全かつ効率的に進められます。

## 主な機能

- **コマンド手順書管理** -- コマンド手順をリストとして保存・編集
- **ステップ実行** -- コマンドを1つずつターミナルに入力し、確認後に実行
- **接続管理** -- SSH接続 / ローカルシェルに対応。接続情報を保存して再利用
- **プロンプト検出** -- シェルプロンプトを検出して次のコマンドへ自動遷移
- **操作ログ** -- 実行したコマンドと出力をリアルタイムで記録
- **TTS読み上げ** -- 確認待ちのコマンドを音声で読み上げ
- **ハンドジェスチャー** -- カメラに向かってサムズアップでコマンドを確認（MediaPipe Hand Landmarker）

## スクリーンショット

### コマンド手順書一覧

登録済みのコマンド手順書を一覧表示します。

![コマンド手順書一覧](docs/screenshots/01-list-screen.png)

### コマンド詳細（プレビュー）

リストを選択するとコマンドの内容をプレビューできます。コメント行（`#`）はグレーで、実行コマンドは太字で表示されます。

![コマンド詳細](docs/screenshots/02-detail-screen.png)

### コマンド編集

テキストエリアでコマンド手順書を直接編集できます。

![コマンド編集](docs/screenshots/03-edit-screen.png)

### 接続先選択

Run ボタンを押すと接続先の選択ダイアログが表示されます。保存済みのSSH接続やローカルシェルを選択できます。

![接続先選択](docs/screenshots/04-connection-select-dialog.png)

### 接続先編集

SSH接続の設定（ホスト、ポート、認証方式など）やプロンプトパターンを設定します。

![接続先編集](docs/screenshots/05-connection-edit-dialog.png)

### 実行画面

3カラムレイアウトで、左にコマンド一覧（進捗状況）、中央にターミナル＋確認バー、右にログを表示します。確認バーでコマンドの内容を確認し、OK（Enter）またはSkip（S）を選択します。

![実行画面](docs/screenshots/06-execution-screen.png)

## コマンド手順書の書式

```text
# コメント行（セクション説明として確認バーに表示）
実行コマンド
*****（パスワード入力プロンプト）
```

例：

```text
# アプリケーション停止
systemctl stop myapp

# DBマイグレーション実行
cd /opt/myapp && ./migrate.sh

# 確認
psql -U myapp -d production -c "SELECT version FROM schema_info;"

# アプリケーション再起動
systemctl start myapp
systemctl status myapp
```

## セットアップ

### 前提条件

- Node.js 20+

### インストール

```bash
git clone <repository-url>
cd semi-automatty

# 依存パッケージのインストール
npm install
cd server && npm install
cd ../client && npm install
cd ..
```

### 開発サーバーの起動

```bash
npm run dev
```

サーバー（Express + WebSocket）とクライアント（Vite）が同時に起動します。ブラウザで http://localhost:5173 を開いてください。

### ビルド

```bash
npm run build
```

## アーキテクチャ

```text
client/          Viteベースのフロントエンド（Vanilla TypeScript）
  src/
    main.ts        メインUI・WebSocket通信
    hand-gesture.ts  ハンドジェスチャー検出（MediaPipe）
    tts.ts         TTS読み上げ
    styles/        CSS

server/          Express + WebSocketバックエンド
  src/
    server.ts           HTTPサーバー・REST API
    ws-handler.ts       WebSocket接続管理
    command-orchestrator.ts  コマンド実行制御
    command-parser.ts   コマンド手順書解析
    local-shell.ts      ローカルPTYシェル（node-pty）
    ssh-manager.ts      SSH接続管理（ssh2）
    db.ts              SQLite DB（better-sqlite3）
    logger.ts          ログ管理

shared/          クライアント・サーバー共有型定義
  types.ts       データ型
  protocol.ts    WebSocketメッセージ型
```

### 通信フロー

クライアントとサーバーは2本のWebSocketで接続します。

- `/ws/terminal` -- ターミナルの生データ（PTY入出力）
- `/ws/control` -- JSON制御メッセージ（コマンド確認、状態同期など）

REST API (`/api/command-lists`, `/api/connections`) でコマンド手順書と接続情報のCRUDを行います。

## ライセンス

EPL-2.0
