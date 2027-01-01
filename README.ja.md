# dsh-mesh

[中文](README.md) · [English](README.en.md) · 日本語

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/%40dsh--mesh%2Fplugin-0.1.21-4f6ef7" alt="@dsh-mesh/plugin">
  <a href="docs/personal-agent-swarm.md"><img src="https://img.shields.io/badge/Personal%20Agent%20Swarm-docs-8a5cf6" alt="Personal Agent Swarm ドキュメント"></a>
</p>

**DSH Orb の「Personal Agent Swarm（個人 AI スウォーム／個人 AI 蜂群）」アーキテクチャを支える、端末間連携とメモリの基盤。**

`dsh-mesh` は、複数の PC・スマートフォン・タブレット・クラウド PC 上で動く DeepSeek Harness（DSH）エージェントを、エンドツーエンド暗号化されたひとつのデバイスネットワークに繋げます。**クロスデバイスな Super Memory（超記憶）の共有、端末間のファイル転送と相互操作、元端末がオフラインのときのバックアップからの処理引き継ぎ**を実現し、「リモートで繋がるだけ」ではなく、記憶を共有し、協調し、オフラインでも仕事を引き継ぐ**群知能（スウォーム・インテリジェンス）**を形作ります。

このリポジトリには、主に 3 つの中核プロダクトが含まれます。

1. **スウォーム連携コアエンジンと DSH プラグイン**（`packages/mesh` → `@dsh-mesh/mesh`、配布物としての `packages/mesh-plugin` → `@dsh-mesh/plugin`）：端末ペアリングとマルチデバイスツリー、クロスデバイス Super Memory エンジンとオプションのゼロナレッジ暗号メールボックス、記憶駆動の決定的ファイルバックアップと高速転送、Orb Drop クイック送信、直接クロスデバイスファイル／コマンドツール、リモートキーボード・マウス入力ルーティング。
2. **連携サーバー**（`apps/server`、`@dsh-remote/server`）：アカウント／ペアリングコード認証、デバイス検出、WebRTC シグナリングと TURN 認証情報、Noise 暗号文リレー（Relay）、2 つのデプロイモード（`personal` / `account`）、およびオプションの記憶暗号文メールボックス。サーバーは暗号文を中継するだけで、**デフォルトでは記憶データを一切保存しません**。
3. **拡張された Remote プロトコルと通信基盤**（`packages/plugin`、`packages/protocol`、`packages/crypto`、`packages/webrtc`、`packages/client-core` など）：本リポジトリは [`liguobao/ds-harness-remote`](https://github.com/liguobao/ds-harness-remote) のフォークです。上流の `ds-harness-remote` パッケージと Remote ワークスペース機能を維持しつつ、Noise IK エンドツーエンド暗号化プロトコル、Host/Client ランタイム、WebRTC 通信の上に `mesh.*` RPC、バイナリバックアップ／Drop プロトコル、リモート入力を拡張しています。

> **上流との関係について**：ルートの `package.json`（パッケージ名 `ds-harness-remote`）と `packages/plugin` は、上流 Remote プラグインの形態（サイドバーの Remote 入口、リモートワークスペース、ACP / Codex 対応など）をそのまま保持しており、プロトコル互換と上流マージを容易にしています。DSH Orb の「互联（連携）／跨端超级记忆（Super Memory）／Orb Drop」機能は、別パッケージである **`@dsh-mesh/plugin`** が提供します。**エントリーポイントが異なるため、一般ユーザーが両方を手動で併装する必要はありません**（後述の「どれをインストールすべきか」を参照）。

---

## どれをインストールすべきか？（最初にお読みください）

プロモーション動画から来た方のほとんどにとって、**このリポジトリ内のプラグインパッケージを個別にインストールする必要はありません**。`@dsh-mesh/plugin` は、以下の 2 つの製品にすでに組み込まれています。

| やりたいこと | 入手先・インストール方法 | このリポジトリのエンジン |
| --- | --- | --- |
| **PC でフローティングボール + スウォーム連携を使う**（macOS / Windows） | デスクトッププラグイン [`dsh-orb`](https://github.com/mini-yifan/dsh-orb-cordis)：DSH プラグインページに `dsh-orb` と入力、または `dsh plugin add dsh-orb`（Super Memory・バックアップ・Drop・リモート入力には **0.4.0 以降**を推奨） | **組み込み済み**：ビルド時に `@dsh-mesh/plugin` が `dsh-orb` パッケージ内に同梱され、`dsh-orb/mesh` としてマウントされます |
| **スマホで DSH + スウォーム連携を使う**（Android 8.0 以降 / arm64） | Android アプリ [DSH Orb](https://github.com/mini-yifan/dsh-orb-android)：[www.dshorb.top](https://www.dshorb.top/) または GitHub Releases から APK をダウンロード | **組み込み済み**：ビルド時に `@dsh-mesh/plugin` の tarball がアプリ内のローカル Linux 実行環境（rootfs）へ注入されます |
| **独自のスウォームサーバーを立てる／カスタム配布を作る** | **このリポジトリ**（`apps/server` と `packages/mesh-plugin`） | 後述の「連携サーバーのセルフホスト」と「ソースビルドと連携方法」を参照 |

> **2 つの Android アプリを混同しないでください**：このリポジトリの `apps/android` にあるのは、上流 `ds-harness-remote` の React Native / Expo クライアントです（上流の Remote Host に接続するためのもの）。DSH Orb スウォーム動画に登場するスマホアプリは、別の Flutter 製アプリで、ソースは **[mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android)** にあります。同様に `apps/browser`（ブラウザ拡張の入口）や `apps/vscode` も上流 Remote エコシステムのコンポーネントです。

### エコシステムの 3 リポジトリ

| リポジトリ | 役割 | ライセンス |
| --- | --- | --- |
| [mini-yifan/dsh-orb-cordis](https://github.com/mini-yifan/dsh-orb-cordis) | デスクトップ `dsh-orb` フローティングボールプラグイン（Computer Use、デュアルトラック Agent、音声、連携／Super Memory UI 内蔵） | MIT |
| [mini-yifan/dsh-orb-android](https://github.com/mini-yifan/dsh-orb-android) | スマホアプリ DSH Orb（本体内 DSH エンジン、スマホ操作、フローティングボール、連携・Super Memory・リモート操作画面） | AGPL-3.0（`sdk/` と `examples/` は MIT） |
| **mini-yifan/dsh-mesh**（このリポジトリ） | スウォーム基盤エンジン、配布プラグイン `@dsh-mesh/plugin`、連携サーバー、Remote 暗号プロトコルスタック | MIT |

詳しい解説は **[Personal Agent Swarm — アーキテクチャとプロトコル](docs/personal-agent-swarm.md)**（英語）をご覧ください。

---

## 「スウォーム」はコード上どう実現されているか

動画で紹介された 3 ステップの構造は、このリポジトリのモジュールに対応しています。

### ステップ 1：各端末がそれ自体で十分に優秀（基盤は接続を担当）

単体端末の「できる」力は、デスクトッププラグイン（13 の Computer Use GUI ツール + バックグラウンド `code_agent`）とスマホアプリ（端末内 DSH エンジン + 無障害サービスによるスマホ操作）が担います。このリポジトリは、それら優秀なノード同士が**互いを認識し、接続し、制御できる**ようにします。

- **デバイスツリーとオンライン状態**：`MeshService` が本機およびアカウント内の他端末、ワークスペース、リモートセッション一覧を管理（`tree` / `nodes` / `status`）し、「本機名称」の変更（重複名には自動で連番を付与）やオンライン状態のリアルタイム配信（SSE `/.dsh-mesh/v1/events`）を行います。
- **2 つの参加方法（サーバーの 2 モードに対応）**：
  - **アカウント＋ブラウザ承認で参加**（サーバーが `DSH_MESH_MODE=account` の場合。公式 `dshorb.top` の方式）：端末側で「加入互联（Join interconnect）」スイッチをオン → クライアントが `POST /api/v1/link/start` を呼びブラウザで認証ページを開く → ユーザーがメール認証コードでログインして同意 → 端末が `/link/poll` をポーリングしてペアリング済みの認証情報を自動取得。**ペアリングコードの手動コピーは不要です**。
  - **ペアリング文字列／ペアリングコードで参加**（サーバーが `personal` モードの場合、または管理ページでコード発行する場合）：`dshmesh://<host>/pair?v=1&code=<8桁コード>[&fp=<証明書フィンガープリント>]` 形式の文字列を貼り付けるか QR コードを読み取ります（`parsePairing` がスキーム・バージョン・コード形式・フィンガープリント形式を厳密に検証）。またはホスト・コード・フィンガープリントを手入力します。コードは使い切りで、`CODE_USED` / `CODE_EXPIRED` / レート制限エラーが明示的なコードで返されます。

### ステップ 2：クロスデバイス共有 Super Memory（`SuperMemoryManager` + `SuperMemoryStore` + `memory-crypto`）

- **統一データモデル**：Node.js 標準搭載の `node:sqlite` を使い、独立した `super-memory.sqlite` に保存します（ネイティブコンパイル不要の SQLite 依存なし。スマホの「コンパニオンルーム」用データベースとも完全分離）。
  - **Episodes（作業イベント）**：タイトル、要約、未完了のフォロー項目 `openLoops`、タグ、発生元デバイス、変更・生成ファイルとバックアップレシートを記録。
  - **Facts（長期記憶）**：カテゴリは `profile`（プロフィール）、`preference`（好み・習慣）、`project`（プロジェクト）、`note`（メモ）。常駐コアプロフィールは毎ターン注入され、その他は関連度に応じて召喚（リコール）されます。
  - **OpLog（操作ログ）**：すべての追加・更新・削除が冪等性を持つ順序付きログ項目になり、クロスデバイス同期の最小単位になります。
- **ハイブリッド非同期蒸留（`memory-distiller.ts`）**：
  - ファイル変更・サブエージェント完了・明示的なメモは即座に処理。雑談中心の会話は 3 ターンまたは 15 秒のアイドルでバッファしてまとめて処理。
  - 軽量な `llm.stream` を 1 回呼び出して本文要約、`aliases`（口語の同義語。ベクトル DB 不要の日英・中英リコール向け）、事実の `add` / `update` 訂正アクションを生成。モデル障害時は決定的なローカルルールに自動フォールバックし、記憶を欠落させません。
  - **事実のレシートと文章要約を厳密分離**：ファイルのバックアップ座標、`sha256`、検証状態はバックグラウンド Worker の**コード**が書き込みます（`VERIFIED_BACKUP` レシート）。LLM にパスや成功をでっち上げさせることはありません。
  - 保存前に `redactSensitiveText` で機密らしき文字列をマスク。`memory_note` ツールは `save`（新規保存）、`update`（既存 ID を指定して訂正）、`forget`（トゥームストーン OpLog による全端末完全削除。`deleteBackup` 指定でバックアップ機上の該当ファイル複製も削除可能）を実行します。
- **モデル呼び出しゼロのローカルリコール**：メッセージ送信前に、ローカルで 3 つの軽量コンテキスト（デバイス／バックアップ状況サマリー、最近のクロスデバイス活動、キーワード・エイリアス一致した記憶）を組み立てます。**追加の LLM 呼び出しもベクトルデータベースも不要**です。エージェントが明示的に調べる場合は `memory_search`（コンパクト一覧、デフォルト 10 件・最大 30 件）→ `memory_get`（ID または短縮プレフィックスで 1〜10 件の完全パス、`VERIFIED_BACKUP` レシート、`sha256`、`smartPeek`、`openLoops` を取得）を呼びます。
- **対等ノード間（Peer-to-Peer）同期 + サーバー完全ゼロ保存**：
  - `propagateOps` はまずオンラインの他端末へ、**Noise IK**（`Noise_IK_25519_ChaChaPoly_SHA256`）暗号チャネル経由で `mesh.memory.push` を直接送信します。接続確立時や手動同期時には水位（watermarks）を交換し（`mesh.memory.watermarks` / `mesh.memory.pull`）、欠けている差分だけを双方向にまとめて取得・送信します。同時にオンラインにならない会社 PC と自宅 PC の間でも、スマホを介したマルチホップ中継（Gossip）が機能します。
  - **ゼロ保存の鉄則**：`offlineMailboxEnabled` が `false`（デフォルト）のときは、オンライン端末への送信後に**即座に return し、サーバーのメールボックス API へ一切リクエストを送りません**。
- **オプションのゼロナレッジ「オフライン暗号メールボックス」**（`offlineMailboxEnabled = true` の場合）：
  - オンライン直送に失敗（相手がオフライン等）した端末宛ての増分 OpLog **だけ**を、デバイス群共有の Sync Key（32 バイト、**AES-256-GCM** エンベロープ暗号）で暗号化し、`/api/v1/memory/mailbox/put` にアップロードします。Sync Key は Noise E2EE ピア間 RPC（`mesh.memory.keyExchange`）で交換・収束するため、**サーバーは鍵を一切知りません**。
  - サーバー側 `MailboxStore` の制約：1 エンベロープの暗号文上限 **256 KiB**；アカウント所有者（`owner`）と宛先 `nodeId` 単位で分離；オフライン端末が `pull` → `ack`（受領確認）すると `pendingNodeIds` から削除され、**`pendingNodeIds` が空になった時点で永続化ストレージからそのエンベロープを即座に物理削除**します。端末が取り消（revoke）された場合も `removeNode` で未配信分を清掃します。TTL はデフォルト **7 日**（上限 14 日）で自動破棄。件数・容量クォータ（1 オーナーあたり 200 件 / 2 MiB、全体で 4000 件 / 16 MiB）も設けられています。
  - **ファイルは絶対に保存しない**：メールボックスのスキーマはテキスト差分の暗号文のみを受け付けます。添付ファイルやバックアップファイルがメールボックスを通ることはありません。

### ステップ 3：ファイル互送・相互操作・オフライン引き継ぎ

#### 3.1 エージェント向けクロスデバイスツール

| サブパス入口／ツール | 機能と制約 |
| --- | --- |
| `@dsh-mesh/plugin/device-agent`<br>`device_agent`、`device_agent_devices`、`device_agent_status`、`device_agent_stop` | タスク全体を対象端末のエージェントセッションに実行させます（多段のコーディング、ドキュメント作成、ビルド、PC ソフトやスマホ App の操作など）。ローカル添付の受け渡し、既存 `session_id` への追加指示（`mode: "interrupt"` がデフォルトで即時割り込み、`"queue"` で待機）、状態確認、遠隔タスク停止に対応 |
| `@dsh-mesh/plugin/remote-direct-tools`<br>`remote_fs_roots` / `list` / `search` / `read` / `write` / `manage` / `copy`、`remote_exec` | 相手端末の LLM を起動せずにファイルシステムとシェルを直接操作。`remote_fs_roots` はデスクトップ／ダウンロード／ドキュメント／ドライブやスマホの `/sdcard/DCIM`、設定された受け取り先 `receiveDir` と Android ストレージ権限の状態を返します。`remote_fs_copy` で宛先を省略すると相手の `receiveDir` に入ります。すべての呼び出しに監査用の `purpose` が必須 |
| `@dsh-mesh/plugin/memory-tools`<br>`memory_search`、`memory_get`、`memory_note`、`backup_files` | 記憶の検索・詳細取得・保存／更新／完全削除、ローカルファイル／フォルダの明示バックアップ（50 ファイル超または 200 MB 超の大きなフォルダは、ユーザー確認後に `confirmed: true` を指定） |
| `@dsh-mesh/plugin/return-files`<br>`mesh_return_files` | バックグラウンドのクロスデバイスタスク完了前に、呼び出し元へ返す成果物ファイルのパスを明示的に宣言 |

**`remote_exec` の 2 段階承認（`command-policy.ts`）**：
- **厳密な読み取り専用ホワイトリスト＋構文ガード**（パイプの両側ともホワイトリスト内の読み取り専用コマンドのみ許可）。`readonly` に分類されたコマンドは確認なしで実行されますが、その前に `assertNotSensitiveCommand` で認証情報を読み出す変形コマンドを遮断します。
- それ以外はすべて `requires_approval`：発信元端末に「クロスデバイスコマンド実行確認」カードが表示され、目的・対象端末・ディレクトリ・**マスク済みコマンド**（`redactCommand`）を確認してユーザーが許可した場合のみ送信されます。拒否や確認不能時は `USER_REJECTED` / `APPROVAL_UNAVAILABLE` などの安定した理由コードを返し監査に記録。タイムアウトは最大 `120` 秒です。

#### 3.2 記憶駆動のファイルバックアップ（`backup-client.ts` と Host 側バックアップブリッジ）

- **決定的バックグラウンド Worker**：モデルのコンテキスト外で直列キューとして動作し、**推論トークンを 0** 消費します。ファイルが対象機へ届き、**SHA-256 の原子検証**に合格してから、レシート（端末名、保存先パス、ハッシュ、サイズなど）が記憶に書き込まれて配信されます。相手がオフラインまたは転送失敗の場合は、正直に「未バックアップ」と記録します。
- **高速転送プロトコル**：
  - **直送優先**：LAN / P2P 直送（512 KiB チャンク）を優先し、ダメなら暗号化 Relay（256 KiB チャンク）へフォールバック。同時並行ウィンドウは **4** に厳密に制限し、チャットや制御、記憶同期が大容量転送の後ろで詰まるのを防ぎます。有界リトライ付き。
  - **重複排除と差分**：ファイル全体の SHA-256 が一致すれば即座に完了扱い（`already_synced` 秒传）。`.pptx` / `.docx` / `.xlsx` などは **ZIP エントリ単位の差分**（`zip-delta`）、その他のファイルは **FastCDC コンテンツ定義ブロック差分**（`block-delta`）を使用。一時領域のビットマップによるレジューム（`resumeIndices`）とスマート圧縮（`smartCompress`）に対応。
  - **バイナリペイロード**：相手が `mesh.backup.binary.v1` 機能を広告している場合、Base64 を挟まない生の `"DSHB"` バイナリフレームを使います。
- **受け取り側の管理**：Host 側の受け取りブリッジが保存先ディレクトリ（`backupDir`）、1 ファイル上限（デスクトップ UI で 1〜500 MB 設定可能、デフォルト 100 MB）、ローカルバックアップ用ディスククォータ（デフォルト 10 GB）を制御します。
- **ルーティングの鉄則**：元端末がオンラインなら必ず元端末を優先。元端末がオフラインで、かつ記憶にそのファイルの `VERIFIED_BACKUP` レシートがあり、さらにバックアップ機がオンラインのときだけ、バックアップ機上の複製を使って処理を続けます。バックアップの記録がなければ、バックアップ機のフォルダを当てずっぽうで探し回らず、元端末がオフラインだとそのまま伝えます。

#### 3.3 Orb Drop クイック送信（`drop-client.ts`）

- デスクトップの「ファイルをフローティングボールにドラッグ → 端末ボタンで送信」操作を支えます。事前検査（`inspectDropPaths`）でファイル数・容量・種別を集計し、Office のロックファイル（`~$*`）、`.DS_Store`、`*.tmp`、`*.part` などを除外。すべてのパスに `RemoteFsGuard` の認証情報ブラックリストとシンボリックリンク検査を適用します。
- バックアップと同系統の高速チャンク／バイナリ転送（機能フラグ `mesh.drop.binary.v1`）を使い、**LLM トークン消費ゼロ・Super Memory へ一切書き込みません**。受信側は `receiveDir` に保存され（同名は自動リネームで上書きしない）、`onBatchReceived` を通じてシステム通知が出ます。
- 大量送信の保護：クイック送信で **200 ファイル超または 500 MB 超**、PC バックアップで **50 ファイル超または 200 MB 超**の場合は確認ダイアログが出ます。
- 本機の受け取りスイッチ `prefs.dropEnabled`（デフォルト `true`）：オフにすると他端末からのクイック送信を拒否しますが、AI 会話での `remote_fs_copy` によるファイル送信には影響しません。

#### 3.4 リモートキーボード・マウスと PC アプリ連携（Remote Input）

- リモート入力 RPC（マウス移動・押下・解放・クリック・スクロール、修飾キー組み合わせ、テキスト、`releaseAll`、デスクトップアプリ起動、相手のフローティングボールの `orb` pin/draft/send、ボールのアイコン画像取得など）を定義・中継します。Host 側では `prefs.allowIncoming` が true の場合のみ `remoteInput` ブリッジを公開します。
- 実際のキー・マウス合成は、ホスト製品が Cordis サービス **`orbRemoteInput`** として動的に提供します（デスクトップ `dsh-orb` は macOS / Windows でネイティブ `koffi` を使って実装。Android 本機エンジンはデスクトップ入力バックエンドを持たないため、スマホは主に**操作する側（コントローラー）**になります）。
- スマホアプリの「远程遥控（リモート操作）」画面はこの RPC を使って、トラックパッド操作、ショートカット、カーソル位置への文字入力・音声入力、PC ソフトのクイック起動、PC フローティングボールの遠隔操作を行います。

---

## セキュリティと権限モデル（境界を明確に）

- **伝送路のエンドツーエンド暗号化**：`ds-harness-remote` から継承した固定スイート `Noise_IK_25519_ChaChaPoly_SHA256` を使用します（詳細は [docs/end-to-end-encryption.md](docs/end-to-end-encryption.md)）。LAN・P2P・TURN・WebSocket Relay はどれも暗号文を運ぶだけで、通信経路によって暗号スイートが変わることはありません。
- **二重認可と信頼の前提**：接続にはサーバー側のアカウント所属確認（同一アカウントかつ未取り消し）と、ローカルの公開鍵ピン留め（identity pinning：既知の `deviceId` で公開鍵が変わっていたら `identity_mismatch` で拒否）の両方が必要です。同一アカウントの新しい端末と初めてペアリングする際の公開鍵はサーバーのデバイス一覧経由で配布されるため（初回接続時の信頼・TOFU）、利用する連携サーバーのアカウント管理を信頼する必要があります。公共サーバーを信頼したくない場合はセルフホストしてください。
- **認証情報パスの強制ブラックリスト（`RemoteFsGuard`）**：リモート FS・バックアップ・Drop のすべてのブリッジで共通適用されます。`.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker/config.json`、`.npmrc`、`.netrc`、`~/.dsh/auth*` 群、macOS キーチェーン、Windows 資格情報、`/etc/shadow`、`/proc/self/environ`、`/proc/environ`、およびプラグイン自身の `stateDir` を拒否します。まだ存在しない書き込み先についても、最も近い既存の祖先ディレクトリの実パスを解決してシンボリックリンクによる親ディレクトリ脱出を防ぎ、違反時は `SENSITIVE_PATH_DENIED` を投げます。
- **着信接続の受け入れ制御（`admitPeer`）**：`prefs.allowIncoming` がマスタースイッチ。`allowedCallers` はデバイス ID または名前の許可リストで、**空配列は「同一アカウントの任意の端末を許可」**、要素があればそのリスト内のみ許可します。着信ごとに `prefsProvider` で最新の設定を読むため、変更は即座に反映されます。
- **監査ログ（`audit-log.ts`）**：時刻、方向（自端末→他端末／他端末→自端末）、相手デバイス、目的 `purpose`、操作区分（読取・書込・転送・変更・コマンド）、承認結果（自動只読・ユーザー許可・拒否）、実行結果のみを記録し、**ファイルの中身は一切保存しません**。ローカルルートの `GET /audit` で取得、`DELETE /audit` で消去可能です。
- **サーバー側のプライバシー配慮**：`personal` モードの Caddy 設定は、公网（パブリック）443 ポートにデバイス制御 API と WebSocket だけを公開し、管理ページは `127.0.0.1:8080` にのみバインドします（SSH トンネル経由でのみアクセス。外部からの `/api/v1/admin/*` は 404）。`account` 用の Caddy ログフィルターは、クエリ文字列（link id を含む可能性があるため）や冗長なヘッダー・TLS 情報をログから除去します。トークンリフレッシュはレスポンス喪失からの復旧とリプレイ保護に対応しています（プロトコル文書参照）。

---

## 連携サーバーのセルフホスト（`apps/server`）

サーバーは独立した Node プロセスで、コードは `apps/server`、コンテナ定義は `apps/server/Dockerfile` と `deploy/` にあります。CI は `v*` タグのプッシュ時に `linux/amd64` と `linux/arm64` のマルチアーキテクチャイメージを `ghcr.io/<owner>/dsh-mesh/server`（例：`ghcr.io/mini-yifan/dsh-mesh/server`）へビルド・プッシュします。`deploy/compose*.yaml` はデフォルトでソースからローカルビルド（`build`）するため、ソースからの構築は常に使えます。

### 2 つのデプロイモードの比較

| 項目 | `personal`（個人モード、デフォルト） | `account`（アカウントモード。公式 `dshorb.top` が使用） |
| :--- | :--- | :--- |
| 信頼ドメイン | 1 デプロイ = 1 信頼ドメイン | 1 メールアカウント = 1 信頼ドメイン（マルチテナント分離） |
| 端末の参加方法 | 管理者パスワードで管理ページに入り**使い切りペアリングコード／文字列**を発行 → 端末側で手動ペアリングまたは `dshmesh://…` 貼り付け | 端末側「加入互联」→ ブラウザのポータルで**メールコードでログイン＆承認**（`/api/v1/link/*` のデバイスリンク・ポーリングで自動ペアリング）。ポータルからペアリング文字列の発行も可能 |
| Web 画面 | 簡易管理ページのみ。**`127.0.0.1:8080` にのみバインド**（公网 443 の Caddy はデバイス制御 API と WebSocket だけを中継し、管理・ログインページは 404） | 公開 SPA ポータル（ログイン、`/app/login` 承認、デバイス一覧、ペアリングコード管理など） |
| メール送信 | **不要** | SMTP が必要（Alibaba DirectMail、SES、Resend、Mailgun など一般的な SMTP）。`console`（ログ出力）はローカル試験専用で、公開 URL では `DSH_MESH_ALLOW_CONSOLE_MAIL=1` を明示しない限り拒否されます（**本番で絶対に有効化しないこと**） |
| アカウント系ルート | `/api/v1/auth/email/*`、`/api/v1/portal/*`、`/api/v1/link/*` は**マウントされない（404 は仕様どおり）** | マウントされ、`accounts.sqlite3` にアカウント／チャレンジ／セッションを、`state.json` にデバイス状態を保存 |
| 暗号メールボックス API | **両モードとも利用可能**（`/api/v1/memory/mailbox/put\|pull\|ack\|clear`。端末側でメールボックスを有効にしない限り通信ゼロ） | 同左 |
| TLS とフィンガープリント固定 | デフォルトは自己署名証明書 + `fp`（SPKI SHA-256）フィンガープリント固定。ドメイン不要 | 公開 CA 証明書（Caddy が自動発行）。クライアントは OS の CA ストアで検証（`DSH_SERVER_CERT_FINGERPRINT` は空欄） |

> **セルフホストで最も多い間違い**：`personal` サーバーを建てたのにクライアントで「加入互联」を押してブラウザのメールログインを待つこと。`personal` は `/link/*` やメール認証ルートを公開しないため 404 になります。管理ページの**ペアリング文字列**を「手動ペアリング」から使ってください。動画にある「スイッチを入れる → ブラウザでログインして承認」という体験には **`account` モード**をデプロイしてください。

### 方法 A：個人向けクイックセットアップ（`personal` — ドメインもメールサーバーも不要）

サーバー上（Docker と docker compose が必要）で実行します。

```bash
git clone https://github.com/mini-yifan/dsh-mesh.git
cd dsh-mesh/deploy

# 1) 自己署名証明書を生成し、SPKI SHA-256 フィンガープリントを出力（$SERVER_IP をサーバーの IP に変更）
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout certs/key.pem -out certs/cert.pem -days 3650 \
  -subj "/CN=$SERVER_IP" -addext "subjectAltName=IP:$SERVER_IP"
openssl x509 -in certs/cert.pem -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary \
  | openssl base64 -A | tr '+/' '-_' | tr -d '='
# 最後の行の 43 文字出力が、下の server.env に書く DSH_SERVER_CERT_FINGERPRINT です

# 2) server.env を用意
cp server.env.example server.env
chmod 600 server.env
```

`server.env` を編集：
- `DSH_MESH_MODE=personal`（デフォルトのままで可）
- `DSH_SERVER_PUBLIC_URL=https://<サーバーIP>`（`https://` 必須、パスは付けない）
- `DSH_SERVER_ACCOUNT=<管理者アカウント識別子>`、`DSH_SERVER_PASSWORD=<12 文字以上の強固なパスワード>`
- `DSH_SERVER_CERT_FINGERPRINT=<上で出力した 43 文字のフィンガープリント>`

起動と確認：

```bash
docker compose up -d --build
curl -k https://127.0.0.1/health     # 期待値: {"status":"ok","meshApi":1,...}
```

管理ページを開いてペアリング文字列を発行（外部公開していないため SSH トンネル経由）：

```bash
ssh -L 8080:127.0.0.1:8080 root@<サーバーIP>
# 手元のブラウザで http://127.0.0.1:8080 を開き、ログインしてペアリングコード／文字列を生成
```

各端末（デスクトップの `設定 → Interconnect（dsh-orb互联）`、またはスマホの「互联」ページ）で「手動ペアリング」を開き、`dshmesh://<IP>/pair?v=1&code=…&fp=…` を貼り付けます（またはホスト＋8 桁コード＋フィンガープリントを入力）。証明書を更新する際、同じ秘密鍵を使い続ければ SPKI フィンガープリントも変わりません（変えた場合は新しいフィンガープリントで再ペアリングが必要です）。

詳細は [deploy/README.md](deploy/README.md) を参照してください。

### 方法 B：フル機能のポータル（`account` — チームや複数アカウント向け）

必要なもの：**サーバーに向いたパブリックドメイン**（Caddy の自動 TLS 発行のため 80/443 到達可能）と **SMTP 送信アカウント**。

1. ドメインの A レコードをサーバーの IP に向けます。
2. `deploy/server.env` を作成し（`cp deploy/server.env.example deploy/server.env`）、次を設定します：
   - `DSH_MESH_MODE=account`
   - `DSH_SERVER_PUBLIC_URL=https://mesh.example.com`（ブラウザでアクセスする origin と**完全に一致**させること：スキーム・ホスト・非標準ポート。パスは不可。不一致だと Origin チェックで静的ファイルが 403 になったり白画面になったりします）
   - `DSH_MESH_ACCOUNT_PEPPER=<32 文字以上のランダム文字列>`（生成例：`node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`。**変更すると発行済みの全メールコードと Web セッションが無効になります**が、ペアリング済み端末の認証情報はハッシュのみ保存されているため影響を受けません）
   - メール設定：`DSH_MESH_MAIL_TRANSPORT=smtp`、`DSH_MESH_SMTP_HOST` / `DSH_MESH_SMTP_PORT`（465 暗黙 TLS、または 25/587 STARTTLS）/ `DSH_MESH_SMTP_SECURITY`（`ssl` または `starttls`）/ `DSH_MESH_SMTP_USERNAME` / `DSH_MESH_SMTP_PASSWORD` / `DSH_MESH_MAIL_FROM`（またはリージョンショートカット `DSH_MESH_MAIL_REGION=cn-hangzhou` など）
   - 任意：`DSH_MESH_INVITE_CODE=<新規登録の招待コード>`、`DSH_MESH_ADMIN_EMAILS=<カンマ区切りの管理者メール>`
3. **Caddyfile の準備**：リポジトリ同梱の `deploy/Caddyfile.account` は、作者の本番環境（`dshorb.top` と `www.dshorb.top`）専用で、別コンテナ `dsh-orb-site` や `/app/update.json` 更新ルートを参照しています。独自ドメインで使う場合は専用のシンプルな Caddyfile（例：`deploy/Caddyfile.selfhost`）を作成し、`compose` にマウントします：

   ```caddyfile
   mesh.example.com {
       encode zstd gzip
       reverse_proxy server:8080 {
           header_up X-Forwarded-For {remote_host}
           header_up X-Real-IP {remote_host}
       }
   }
   ```

   `compose.account.yaml` 内のマウント `./Caddyfile.account:/etc/caddy/Caddyfile:ro` を自分のファイルに変更してください（`compose.account.yaml` は既に `DSH_SERVER_HOST=0.0.0.0`、専用のアカウント SQLite ボリューム、Caddy コンテナ用の `DSH_SERVER_TRUSTED_PROXY_IPS: 172.16.0.0/12` を設定済みです）。
4. 起動と確認：

   ```bash
   cd deploy
   docker compose -f compose.account.yaml up -d --build
   curl https://mesh.example.com/health
   ```

5. クライアント設定：デスクトップの **Settings → Interconnect** で「他のサーバー（Another server）」に `https://mesh.example.com` を入力（スマホにも同じサーバー URL を入力）し、「加入互联」をオンにして、自分のポータルでメールコードのログインと承認を完了します。

レート制限（コード有効期限 600 秒、送信間隔 60 秒、1 日の送信上限など）と運用詳細は **[docs/server-accounts.md](docs/server-accounts.md)** および `deploy/server.env.example` のコメントを参照してください（実際の読み込みは `apps/server/src/config.ts` と `account-config.ts` のコードが正です）。

### セルフホスト時の STUN/TURN と Relay レート制限

- ICE 設定をしない場合は暗号化 Relay 接続にフォールバックします。`DSH_SERVER_STUN_URLS` を設定すると NAT 越えの P2P 直結が確立しやすくなります。
- 対称 NAT 向けの TURN 経路を用意する場合は、coturn をデプロイして `DSH_SERVER_TURN_URLS` を設定し、`DSH_SERVER_TURN_SECRET`（coturn REST API 共有秘密鍵）**または**静的な `DSH_SERVER_TURN_USERNAME` / `DSH_SERVER_TURN_PASSWORD` のどちらか一方を指定します（両方同時は不可）。サーバーは `GET /api/v1/turn/credentials` で短期 TURN 認証情報のみを発行し、共有秘密をクライアントへ渡しません。
- オプションのロスレスな Relay 帯域制限：`DSH_SERVER_RELAY_MAX_BPS_PER_LINK` と `DSH_SERVER_RELAY_MAX_BPS_GLOBAL` を設定すると、TCP バックプレッシャー（`ws.pause`/`resume`）を使ってフレーム欠落や Noise フレーム順序崩壊なしに速度を制限します。

---

## ソースビルド・パッケージング・連携方法

### パッケージ構成

| パス | パッケージ名／役割 | 説明 |
| --- | --- | --- |
| `packages/mesh` | `@dsh-mesh/mesh` | スウォームの中核 TypeScript 実装：`MeshService`、`MeshHost`、`SuperMemoryManager`、`BackupClient`、`DropClient`、記憶用 SQLite ストレージと暗号化、ツール実装、ローカル HTTP ルート `registerMeshRoutes` |
| `packages/mesh-plugin` | `@dsh-mesh/plugin` | **配布単位**：`src/index.ts` が `@dsh-mesh/mesh` を再エクスポートし、tsdown で `bundle/` にバンドル、`scripts/pack-phone.py` で決定的な `dist-phone/dsh-mesh-plugin-<version>.tgz` に梱包 |
| `packages/plugin`（およびルート） | `ds-harness-remote` | フォーク元 Remote Host ランタイムと内部ブリッジの実装（`ds-harness-remote/internal` が `HostPluginRuntime`、`RemoteFsBridge`、`RemoteExecBridge`、`BackupHostBridge`、Drop／入力ブリッジ、`RemoteFsGuard` などを提供） |
| `packages/protocol` / `crypto` / `webrtc` / `client-core` | `@dsh-remote/*` | ワイヤプロトコル定義、Noise 暗号化、WebRTC データチャネル、適応型トランスポートのクライアント中核 |
| `apps/server` | `@dsh-remote/server` | 連携サーバー（Node HTTP/WebSocket + Vite でビルドするポータル SPA） |

### `@dsh-mesh/plugin` のビルドとパッケージング

環境：Node.js **24.x**（開発・CI 基線は `24.9.0`。組み込み `node:sqlite` を使用）と pnpm **9.15.4**（ルート `package.json` の `packageManager` で固定。`corepack` で有効化）。

```bash
pnpm install --frozen-lockfile

# 1) コアパッケージ @dsh-mesh/mesh をビルド（src -> dist）
pnpm --filter @dsh-mesh/mesh build

# 2) tsdown でバンドル —— tsdown バイナリはルートの node_modules にあるためルートコンテキストで実行
cd packages/mesh-plugin
../../node_modules/.bin/tsdown --config tsdown.config.ts

# 3) 決定的な phone tarball を作成（mtime/uid/gid 固定、エントリ順ソート、gzip mtime 0）
pnpm pack:phone    # python3 scripts/pack-phone.py を実行し dist-phone/dsh-mesh-plugin-<version>.tgz を生成
```

> **リリース時の鉄則（超重要）**：
> - `packages/mesh-plugin/package.json` と `packages/mesh-plugin/dsh-plugin.json` の `version` を**必ず同時に**上げてください。スマホのランタイムは `DSH_PLUGIN_VERSION` と `package.json` のバージョンが一致しない tarball の展開を拒否します。
> - **バージョンを上げただけでは製品に届きません**：どちらの消費リポジトリもこのパッケージを自分で再ビルドしないため、パッケージ後に必ず両方へ配り直してください。
>   - **デスクトップ側**：`dsh-orb-cordis/packages/bundle` に移動して `node scripts/sync-mesh.mjs` を実行します（`../dsh-mesh/packages/mesh-plugin/dist-phone/` 内のバージョンソートで最大の `.tgz` を選んで `vendor/mesh` を更新します。古い tarball が残っていると誤るので `diff -rq` で確認推奨）。その後 `pnpm --filter dsh-orb run pack` でデスクトッププラグインを再梱包します。
>   - **スマホ側**：新しい tarball とその固定 SHA-256 を `dsh-orb-android` のランタイム同梱設定に反映して rootfs を再構築し（`dsh-orb-android` の `runtime/` を参照）、APK／ランタイムパッケージをビルドし直します。
> - 古い tarball を残すべき理由や、2 箇所のエージェントプロンプトを同時に更新すべき理由などの詳細は **[packages/mesh-plugin/README.md](packages/mesh-plugin/README.md)** にあります。

### デスクトップ・スマホ各製品での組み込み例

- **デスクトップ `dsh-orb`**（`packages/bundle/cordis.patch.yml`）：同梱バンドルを `dsh-orb/mesh` 配下の名前でマウントします。
  - アプリレベルの行：`- id: dsh-mesh  name: 'dsh-orb/mesh'`（`defaultServer: 'https://dshorb.top'` などの設定）。
  - Computer Use プリセット内のツール行：`dsh-orb/mesh/device-agent`、`dsh-orb/mesh/remote-direct-tools`、`dsh-orb/mesh/memory-tools`。成果物返却用プリセットには `dsh-orb/mesh/return-files`。
  - デスクトップ Host は `orbRemoteInput` サービスを提供してリモート入力ブリッジに使わせ、`packages/host` 側で `/.dsh-orb/mesh/*` をプラグインの `/.dsh-mesh/v1/*` 契約へ変換して設定ページや連携ウィンドウに提供します。
- **スマホ DSH Orb Android**：`runtime/` ビルドが tarball を rootfs のプラグインディレクトリに展開し、エンジンのオーバーレイ（`cordis.patch.yml` と `phone-background.patch.yml`）が `@dsh-mesh/plugin` 本体をアプリ層に、サブパスの各ツール群を `orb-phone` とバックグラウンドプリセットに絶対パスでマウントし、プロンプトにもクロスデバイスツールと記憶のルーティングルールを記述します。Flutter の画面は App ↔ エンジン間の HTTP ブリッジ経由で同じ API を呼びます。

### 独自の Cordis ホストにマウントする場合（上級者向け）

`typertGateway` を提供する DeepSeek Harness Host（Node プロセス）上で動かす場合に直接マウントできます（`@dsh-mesh/plugin` は `typertGateway` を inject し、ローカル HTTP 管理ルートはオプションの `webServer` と `connection` サービスも利用します）。

- アプリ層のプラグイン行：`id: dsh-mesh`、`name: '@dsh-mesh/plugin'`
- モデルプリセットに追加するツールサブパス：
  - `@dsh-mesh/plugin/device-agent`
  - `@dsh-mesh/plugin/remote-direct-tools`
  - `@dsh-mesh/plugin/memory-tools`
  - `@dsh-mesh/plugin/return-files`（バックグラウンド成果物を呼び出し元へ返したい場合）

主な `MeshConfig` 設定項目（デフォルト値は `packages/mesh/src/config.ts`）：

| フィールド | 型 / デフォルト | 説明 |
| --- | --- | --- |
| `defaultServer` | `string`、デフォルト `""` | 画面に最初から表示するデフォルトサーバー URL。**ソースパッケージ自体は公開サーバー URL を内蔵していません**。配布製品側（例：`dsh-orb` は `https://dshorb.top`）が注入します |
| `deviceName` | `string` | 初期の本機名称（未指定時は正規化したホスト名。重複時は自動で連番） |
| `stateDir` | `string`、デフォルト `~/.dsh/dsh-mesh` | 秘密鍵、ペアリング状態、`memory-sync-key.json`、`super-memory.sqlite`、監査ログの保存ルート（サーバーごとにスコープ別サブディレクトリに分離） |
| `receiveDir` | `string` | ファイルのデフォルト受け取り先（未指定時は OS ごとのデフォルト：PC ならダウンロード下の `dsh-mesh`、Android なら `/sdcard/Download/DSH-Go/mesh`） |
| `forceRelay` | `boolean`、デフォルト `false` | `true` にすると LAN/P2P/TURN の直結アップグレードを無効化し、サーバー Relay のみを使用 |
| `serverUrl` / `serverFingerprint` | `string` | ローカルの `state.json` を紛失した場合などの復旧用エスケープハッチ。通常はペアリング／ログイン手順で設定 |
| `mock` | `boolean`、デフォルト `false` | UI 開発専用のローカル静的モックデータモード（実際の接続・転送は発生しません） |
| `logLevel` | `'debug' \| 'info' \| 'warn' \| 'error'`、デフォルト `'info'` | プラグインのログレベル |

起動後、プラグインは Cordis コンテキストに **`mesh` サービス**（`MeshService` インスタンス。他のプラグインは `ctx.get('mesh')` で利用可能）を提供し、ローカル HTTP 管理ルート `/.dsh-mesh/v1/*` を登録します（認証・loopback/オリジン保護付き）：

- 状態・ペアリング：`GET /status`、`POST /pair`、`POST /unpair`、`POST /link`、`POST /link/poll`、`POST /link/cancel`、`GET /link/status`、`POST /name`
- 設定・ツリー・監査：`GET/PUT /prefs`、`GET /nodes`、`GET /tree`、`GET /events`（SSE）、`GET /interactions`、`GET /tasks`、`GET/DELETE /audit`
- 記憶：`GET /memory/status`、`GET/PUT /memory/prefs`、`POST /memory/incognito`、`GET/POST /memory/items`、`POST /memory/sync`
- バックアップ・Drop：`GET /backup/status`、`PUT /backup/prefs`、`POST /backup/files`、`POST /drop/inspect`、`POST /drop/send`、`GET /drop/jobs`、`GET /drop/events`

---

## ビルド・型チェック・テストコマンド

ルートの `package.json` には `scripts` がないため、CI と同様に `pnpm --filter` で対象パッケージを指定して実行します。

```bash
# スウォーム中核エンジンのテスト（vitest）と型チェック
pnpm --filter @dsh-mesh/mesh test
pnpm --filter @dsh-mesh/mesh check

# フォーク版 Remote Host プラグイン
pnpm --filter ds-harness-remote build
pnpm --filter ds-harness-remote test

# サーバーの型チェック・ビルド・テスト
pnpm --filter @dsh-remote/server check
pnpm --filter @dsh-remote/server build
pnpm --filter @dsh-remote/server test
```

配布物の検証スクリプトは `scripts/` にあります（`verify-dsh-plugin.mjs`、`verify-packed-webrtc.mjs` など）。単体テストの通過は、実際の NAT 越え・スマホメーカー独自のバックグラウンド制限・管理者権限ウィンドウを跨いだ実機 E2E 検証の代わりにはなりません。過去に記録された検証範囲の注意点は `AGENTS.md` も参照してください。

---

## プロトコル・互換性・上流ドキュメントの案内

このリポジトリは、上流 `ds-harness-remote` のワイヤプロトコルと DSH Orb のメッシュ拡張の両方を抱えています。古い文書を読む際は、2 つの入口（Upstream Remote と `@dsh-mesh/plugin`）を区別してください。

### スウォーム関連（Orb Mesh / Super Memory / Drop）

- **[Personal Agent Swarm — アーキテクチャとプロトコル](docs/personal-agent-swarm.md)**（詳細な設計・プロトコル解説。現在英語版）
- [packages/mesh-plugin/README.md](packages/mesh-plugin/README.md) — パッケージング、バージョニング、リポジトリ間同期ルールの権威文書
- [packages/plugin/README.md](packages/plugin/README.md) — 上流 Host プラグインと Remote Tool 注入の説明
- [docs/device-pairing-v1.md](docs/device-pairing-v1.md) — デバイスペアリングのメモ
- [docs/PRIVACY.md](docs/PRIVACY.md) — 上流 Remote のプライバシー説明（Super Memory の「デフォルトでサーバー 0 保存／暗号メールボックス」の方針は本 README とスウォーム解説文書を正としてください）

### 暗号・ネットワーク・プロトコルの土台

- [docs/end-to-end-encryption.md](docs/end-to-end-encryption.md) — Noise IK スイート、鍵管理と公開鍵ピン留め、二重認可と初回公開鍵の信頼境界
- [docs/network.md](docs/network.md) — 発信接続、LAN / P2P / TURN / Relay の適応経路選択と復旧
- [docs/protocol.md](docs/protocol.md) — Remote Protocol v1 ワイヤプロトコル仕様
- [docs/server-accounts.md](docs/server-accounts.md) — `DSH_MESH_MODE=account` の詳細設計（このリポジトリのコードと一致）
- [deploy/README.md](deploy/README.md) — `personal` モード（自己署名証明書）のデプロイ手順
- [docs/compatibility.zh.md](docs/compatibility.zh.md)（[English](docs/compatibility.md)）— 上流 Remote プラグインと DSH `0.2.x` の互換性メモ（なおデスクトップ `dsh-orb@0.4.0` 自体は `0.4.0-rc.1` 向けにビルドされ `>=0.1.7-rc.2 <0.5.0-0` を宣言しています。メッシュ Host は `typertGateway` 等の公式 Typert キャリアを利用します）
- [docs/README.md](docs/README.md) — 全ドキュメント索引（上流の ACP や `apps/vscode` などのテーマを含む）

---

## 上流の由来とクレジット（重要）

このリポジトリは、**李国宝（liguobao）** 氏による **[liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote)**（[MIT License](LICENSE)）をフォークして開発されています（git の `upstream` リモートは `https://github.com/liguobao/ds-harness-remote.git` を指しています）。

上流が築いた **Noise IK エンドツーエンド暗号化プロトコル、Host/Client の Typert ランタイムラッパー、WebRTC（LAN/P2P/TURN）適応型通信、Relay 中継、デバイス認証情報モデル**があったからこそ、DSH Orb のスウォーム基盤が実現できました。李国宝氏および上流のすべてのコントリビューターに深く感謝します。

このフォークで主に追加・変更した点：

- 独立して配布可能なスウォームプラグイン `packages/mesh`（`@dsh-mesh/mesh`）と `packages/mesh-plugin`（`@dsh-mesh/plugin`）を新設（上流のサイドバー UI は読み込まない構成）。
- クロスデバイス Super Memory エンジン、AES-256-GCM ゼロナレッジメールボックスプロトコル、バックグラウンドバックアップ Worker を追加し、サーバーに `/api/v1/memory/mailbox/*` ルートと容量・TTL 制約を拡張。
- Remote の内部ブリッジ群を拡張：直接ファイル／コマンドブリッジ（`RemoteFsBridge` / `RemoteExecBridge`）、バックアップ Host ブリッジ、Orb Drop ブリッジ、リモート入力ブリッジ、`"DSHB"` バイナリフレーム、ZIP／ブロック単位の差分転送を追加。
- サーバーに `DSH_MESH_MODE` の 2 モード構成（`personal` と、メールコード・デバイス承認ポーリング・ポータル・SQLite 分離を備えたマルチテナント `account`）を拡張し、ロスレスな Relay レート制限や経路選択ログを追加。
- 上流 Remote 本来のマルチバックエンド・リモートワークスペース機能（ACP による Codex、Cursor、Antigravity などの接続）やリモートサイドバーはルートの `ds-harness-remote` パッケージ内で引き続き維持していますが、その検証範囲は上流のドキュメントと CI に準じるもので、DSH Orb スウォーム UI の動作保証を意味するものではありません。

## ライセンス

[MIT](LICENSE)。上流から派生した部分の著作権は原著作者およびコントリビューターに帰属し、MIT ライセンスに従います。サブパッケージ内のサードパーティ依存関係はそれぞれのライセンスに従います。

DSH Orb および dsh-mesh はコミュニティ開発者によるオープンソースプロジェクトであり、DeepSeek AI とは提携・推奨・所属の関係にありません。DeepSeek の名称やロゴはそれぞれの権利者に帰属します。
