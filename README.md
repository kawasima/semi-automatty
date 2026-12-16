# semi-automatty

サーバー移行やDBマイグレーションなど、手順書に沿ったコマンド実行を**半自動化**するWebアプリケーションです。

事前に登録したコマンド手順書を1つずつターミナルに流し込み、オペレーターが内容を確認してから実行（Enter）するフローを提供します。完全自動化では怖い本番作業を、安全かつ効率的に進められます。

## 主な機能

- **コマンド手順書管理** -- コマンド手順をリストとして保存・編集
- **ステップ実行** -- コマンドを1つずつターミナルに入力し、確認後に実行
- **接続管理** -- SSH接続 / ローカルシェルに対応。接続情報を保存して再利用
- **プロンプト検出** -- 出力が100ミリ秒止まったとき、最後の行がシェルプロンプトなら次のコマンドへ進みます。終了ステータスは見ていないので、画面とログには「プロンプトが戻った」とだけ記録し、成功したとは言いません。30秒たってもプロンプトが戻らないときは次のコマンドを入力せずに止まり、完了・失敗のどちらにするかを操作者に尋ねます（待ち続ければ、遅れて戻ったプロンプトでそのまま進みます）
- **パスワード入力** -- パスワード行（`*****`）は直前のコマンドへの入力です。そのコマンドが `Password:` のような行を出したらパスワードを尋ね、送ったあとも同じコマンドの終わりを待ちます。パスワードを尋ねずにプロンプトが戻ったら、そのパスワード行は送らずに飛ばします。パスワードをスキップしても次のコマンドには進まず、コマンドが入力を待ったままなら操作者がターミナルで答えるか、完了・失敗を決めます
- **一操作一承認** -- 承認・スキップはどのコマンドへの回答かを含めて送り、サーバーはいま待っている確認以外への回答を拒否します。確認が出てから0.4秒は回答を受け付けないので、ダブルクリックや素早い二度押し、Enter の押しっぱなしで次のコマンドまで承認されることはありません
- **操作ログ** -- 実行したコマンドと出力をリアルタイムで記録
- **TTS読み上げ** -- 確認待ちのコマンドを音声で読み上げ
- **ハンドジェスチャー** -- カメラに向かってサムズアップでコマンドを確認（MediaPipe Gesture Recognizer）。確認待ちのコマンドが表示されてから一度手を下ろし、サムズアップを0.5秒保つと実行します。上げたままの手で次のコマンドが実行されることはありません。手が映っていても形を判定できないフレームは「下ろした」とは数えません

確認のためにターミナルへ入力したコマンドと実際に実行される行について、保証できるのは次の範囲です。確認待ちの間、操作者のキー入力はシェルに届きません。コマンドは Ctrl+E と Ctrl+U で行を消してから入力するので、前のコマンドの実行中に打ったキーが前に付くこともありません。ただし行の消去はシェルの行編集に頼っていて、bash と zsh の emacs キーバインド、fish、sh や dash のような行編集のないシェルで働きます。vi キーバインドには対応していません。シェルがその行を実際に実行したか、成功したかは出力とプロンプトから推し量るだけで、確かめてはいません。

画面の Content-Security-Policy は自分のサーバー以外からの読み込みと通信をすべて止めます（`default-src 'self'`）。MediaPipe Tasks は認識器を作るとGoogleのサーバー（`odml.pa.googleapis.com`）へ利用統計を1分ごとに送ろうとしますが、これも外へは出ません。E2E テストは外部への通信をすべて遮断したブラウザーで、カメラの起動からジェスチャーでの承認まで動くことを確かめています。

サーバーは自分の画面からの要求だけに応えます。ブラウザーはどのサイトのページからでも localhost へ要求を送れるので、Origin ヘッダーが自分のオリジンでない要求と、Host ヘッダーがこのマシン以外の名前の要求（DNS rebinding）は 403 で断ります。SSH のホスト鍵は初めての接続で指紋を見せて確認を求め、信頼した鍵を接続情報に保存します。鍵が変わっていたら警告し、操作者が信頼するまで認証に進みません。保存した秘密鍵はサーバーが使うだけで、ブラウザーには返しません。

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
*****（直前のコマンドが尋ねるパスワード）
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

- Node.js 24.18 以上の 24.x、または 26.3 以上の 26.x（開発の標準は `.node-version` の 26）
- npm 11.16 以上（上記の Node.js に同梱されています）

`.npmrc` で `engine-strict` を有効にしているので、対応外の Node.js / npm ではインストールの時点でエラーになります。

### インストール

```bash
git clone <repository-url>
cd semi-automatty
npm ci
```

ルート・`client`・`server` は npm workspaces で1つにまとめてあり、ルートでの `npm ci` だけで全部入ります。インストールの最後に、better-sqlite3 と node-pty が実際に動くかを確認します（`npm run check:runtime` で単体実行もできます）。同じ確認はサーバー起動時にも行います。

依存パッケージのインストールスクリプトは、ルートの `package.json` の `allowScripts` に書いたものだけが実行されます（`.npmrc` の `strict-allow-scripts`）。インストールスクリプトを持つ依存を新たに追加すると `npm ci` が失敗するので、`npm install-scripts approve <pkg>` か `npm install-scripts deny <pkg>` で扱いを決めてください。

### 開発サーバーの起動

```bash
npm run dev
```

サーバー（Express + WebSocket）とクライアント（Vite）が同時に起動します。ブラウザで http://localhost:5173 を開いてください。

### ビルドと本番起動

```bash
npm run build
npm start
```

ビルド済みのクライアントをサーバーが配信します。http://127.0.0.1:3000 を開いてください。

### 環境変数

| 変数 | 既定値 | 内容 |
|---|---|---|
| `PORT` | `3000` | サーバーのポート。`npm run dev` では Vite のプロキシ先も同じ値になります |
| `HOST` | `127.0.0.1` | サーバーの待ち受けアドレス |
| `SEMI_AUTOMATTY_DATA_DIR` | `<リポジトリ>/data` | SQLite DB の置き場所。SSH 秘密鍵を平文で含むことがあります |
| `SEMI_AUTOMATTY_CLIENT_DIST` | `<リポジトリ>/client/dist` | 配信するクライアントのビルド |

### 対応ブラウザ

Chrome / Edge 111 以上、Firefox 114 以上、Safari 16.4 以上。`client/vite.config.ts` の `build.target` と揃えています。ハンドジェスチャーには WebAssembly とカメラが必要です。

### テスト

```bash
npm run typecheck   # 型チェック
npm test            # 単体テストと結合テスト（実 PTY、プロセス内 SSH サーバー）
npm run test:e2e    # 本番ビルドをブラウザで操作する E2E テスト
```

E2E テストの初回は `npx playwright install chromium` でブラウザを入れてください。どのテストも一時ディレクトリの DB を使うので、`data/` の DB には触れません。ハンドジェスチャーの E2E は、MediaPipe のテスト画像から作った動画を Chromium の仮想カメラに流して、承認されるべき手形と、されてはいけない手形の両方を確かめます。

GitHub Actions では、ubuntu と macOS、Node.js 24.18.0 と 26 の組み合わせで、`node_modules` のない状態から上記をすべて実行します。

## アーキテクチャ

```text
client/          Viteベースのフロントエンド（Vanilla TypeScript）
  src/
    main.ts        メインUI・WebSocket通信
    hand-gesture.ts  ハンドジェスチャー検出（MediaPipe Gesture Recognizer）
    gesture-observation.ts 認識結果を承認判定の材料（承認・手を下ろした・不明）に変換
    approval-gate.ts ジェスチャーを承認とみなすタイミングの判定
    tts.ts         TTS読み上げ
    styles/        CSS

server/          Express + WebSocketバックエンド
  src/
    index.ts            起動処理（ネイティブモジュールの確認が通ってから serve.ts を読み込む）
    serve.ts            DB・HTTP・WebSocket の起動
    config.ts           パス・ポートなど設定の解決
    runtime-check.ts    ネイティブモジュールの動作確認
    server.ts           HTTPサーバー・REST API
    input.ts            外から来る入力（Origin/Host、REST の本文、WebSocket メッセージ）の検証
    ws-handler.ts       WebSocket接続とセッションの所有者管理
    command-orchestrator.ts  コマンド実行制御
    prompt-detector.ts  シェルプロンプトの検出
    command-parser.ts   コマンド手順書解析
    local-shell.ts      ローカルPTYシェル（node-pty）
    ssh-manager.ts      SSH接続管理（ssh2）
    db.ts              SQLite DB（better-sqlite3）
    logger.ts          ログに時刻を付けてクライアントへ送る

shared/          クライアント・サーバー共有型定義
  types.ts       データ型
  protocol.ts    WebSocketメッセージ型

e2e/             Playwright による E2E テスト
```

### 通信フロー

クライアントとサーバーは1本のWebSocket（`/ws/session`）で接続します。テキストフレームはJSONの制御メッセージ（接続、コマンド確認、状態同期など）、バイナリフレームはターミナルの生データ（PTY入出力）です。

クライアントは接続先とコマンド手順書を ID で指定し、サーバーが DB から読み込みます。メッセージで受け取るのは操作者が入力したパスワードだけです。

セッションは同時に1つだけで、それを作ったソケットのものです。別のソケットから接続すると前のセッション（接続中のものも含む）は取り消され、前のソケットにはその旨が届きます。ソケットを閉じればセッションも終わります。確認・スキップなどの回答はステップ番号付きで送り、サーバーはいま待っているステップ以外への回答を拒否します。

REST API (`/api/command-lists`, `/api/connections`) でコマンド手順書と接続情報のCRUDを行います。

## ライセンス

EPL-2.0
