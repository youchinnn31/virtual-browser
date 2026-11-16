# LCP区間計測の実装設計

画像データと位置情報は、従来どおり同じJSONメッセージで送受信する。
従来の①と⑨は分離せず、端末のLCP全体からサーバー内・端末受信後の経過時間を引いて求める。
計測対象は従来の `firstImageMs`、すなわち端末の試行開始から最初の `drawImage()` 直後までとする。

## 集約先と識別子

- 集約・算出・永続化は評価サーバーに一本化する。
- 既存の `runId → evaluationId → trialId` の関係を使う。
- 画像単位の突き合わせには `(trialId, imageIndex)` を使う。
- どの画像をLCPの内訳に採用するかは、端末の `firstImageIndex` で決める。
- サーバーは送信する全画像の時刻をメモリに保持する。送信後の画像化と端末の読み込みは並行して進むため、最後の画像までの経過時間をLCPから引かない。
- 計測用のDB書き込み・追加の画像応答待ちは、画像処理の途中に挿入しない。試行終了時に記録をまとめて保存する。

## 時計と記録形式

サーバーはNode.jsの `performance.now()`、端末はブラウザの `performance.now()` を使う。
サーバーの時計と端末の時計の値は直接引き算しない。

サーバーの基準時刻は、該当する `trial:start` のWebSocket受信ハンドラー冒頭とする。
JSON解析前に時刻を取得し、解析後に判明した `trialId` にその時刻を結び付ける。
サーバーの記録は、この基準からの経過ミリ秒で保持する。

端末の基準時刻は、既存の `trial.startedAt` とする。
既存のLCP値との比較を保つため、この計測開始位置は動かさない。
端末の各記録は `performance.now() - trial.startedAt` の経過ミリ秒で保持する。

同じ境界を隣接区間の終了・開始に共用する。処理前後をそれぞれ独立に測って合算すると、処理間の待ちやつなぎのコードが抜けるため、この方法は採らない。
計算・DB保存は丸める前の値で行い、表示時だけ丸める。

## サーバー側の境界

| 記号  | イベント名       | 記録位置                                                                            |
| ----- | ---------------- | ----------------------------------------------------------------------------------- |
| S0    | request_received | 該当する `trial:start` のWebSocket受信ハンドラー冒頭、JSON解析前。サーバー基準の0ms |
| S1    | navigation_start | `page.goto()` の直前                                                                |
| S2    | navigation_end   | `page.goto()` が解決した直後                                                        |
| S3    | candidates_ready | 再アクセスでは候補一覧のDB取得完了直後                                              |
| S4(i) | capture_start    | 画像iの `screenshot()` の直前                                                       |
| S5(i) | capture_end      | 同じ `screenshot()` の解決直後                                                      |
| S6(i) | compression_end  | 同じ画像の `compress()` の解決直後                                                  |
| S7(i) | send_start       | Bufferの数値配列化・JSON文字列化を終え、`ws.send(serialized)` を呼ぶ直前            |

`sendTrialImage()` は撮影済みBufferを受け取るため、S4・S5は呼び出し側で記録して渡す必要がある。
S6・S7は `sendTrialImage()` 内で記録する。
S7は送信コールバックではなく送信呼び出し直前とし、その後の送信キュー待ちやWebSocket内部処理は残差に含める。
画像メッセージへ計測用タイムスタンプを追加する必要はない。サーバー内のMapに保存すればよい。

サーバー内の7区間は、対象画像iについて次のように求める。

| 従来の区間 | 保存項目                       | 計算          |
| ---------- | ------------------------------ | ------------- |
| ②          | server_request_ms              | S1 − S0       |
| ③          | server_navigation_ms           | S2 − S1       |
| ④          | server_candidate_info_ms       | S3 − S2       |
| ⑤          | server_until_target_capture_ms | S4(i) − S3    |
| ⑥          | server_capture_ms              | S5(i) − S4(i) |
| ⑦          | server_compression_ms          | S6(i) − S5(i) |
| ⑧          | server_payload_ms              | S7(i) − S6(i) |

これらの総和は `server_elapsed_ms = S7(i) − S0` になる。
⑤には、候補探索・座標取得・見つからない候補の処理に加え、対象画像より前の画像の撮影・圧縮・送信処理も含まれる。
対象画像がビューポート画像なら、そこまでの候補画像の処理・通知・スクロール処理なども含まれる。
対象画像以外の⑥・⑦・⑧をさらに足すことはしない。⑤との二重計上になる。

初回アクセスも参考値として同じ仕組みで記録できるようにする。この場合のS3はObserverの回収・候補保存完了直後とし、④は候補保存等の後処理も含む。
③は新しい `server_navigation_ms` として記録する。既存の `navigation_ms` の初回NULL・再アクセスのみ集計という仕様は変えない。再アクセスでは同じ境界から両者を求める。

## 端末側の境界

| 記号  | イベント名          | 記録位置                                                                    |
| ----- | ------------------- | --------------------------------------------------------------------------- |
| C0    | trial_start         | 既存の `trial.startedAt`。端末基準の0ms                                     |
| C1(i) | image_received      | 画像iのWebSocket受信ハンドラー冒頭、JSON解析前                              |
| C2(i) | json_parse_end      | `JSON.parse(event.data)` の直後                                             |
| C3(i) | image_src_start     | Uint8Array・Blob・URL・イベント設定を終え、`image.src = url` を実行する直前 |
| C4(i) | image_load_callback | `image.onload` コールバックの冒頭                                           |
| C5(i) | canvas_draw_end     | `context.drawImage()` の直後。既存の `firstImageMs` と共用する時刻          |

WebSocket受信処理では、JSON解析前後の時刻を取得し、解析後のメッセージとともに `receive()`、`renderImage()` へ渡す。
`renderImage()` の冒頭から測り始めると⑩のJSON解析を計測できないため、受信ハンドラーに計測点を置く。
各画像の時刻は、その画像のonloadクロージャーが保持する。一時変数を全画像で共有しない。

| 従来の区間 | 保存項目                | 計算          |
| ---------- | ----------------------- | ------------- |
| ⑩          | client_json_parse_ms    | C2(i) − C1(i) |
| ⑪          | client_image_prepare_ms | C3(i) − C2(i) |
| ⑫          | client_load_wait_ms     | C4(i) − C3(i) |
| ⑬          | client_canvas_ms        | C5(i) − C4(i) |

これらの総和は `client_elapsed_ms = C5(i) − C1(i)` になる。
⑪にはメッセージ振り分け・ID確認など、JSON解析後からsrc設定までのコードも含まれる。
⑫は画像読み込み・通知待ちであり、純粋なデコード時間とはしない。
⑬はCanvas API呼び出し直後までであり、物理画面への表示完了の計測には変更しない。

## 端末からサーバーへの返却

既存の `trial:metric` を拡張する。最初に描画できた画像の記録だけを、この既存通知に同梱する。
画像ごとの追加通知や計測前の追加往復は設けない。

```json
{
  "action": "trial:metric",
  "trialId": "trial-id",
  "firstImageIndex": 2,
  "firstImageMs": 1000,
  "timingVersion": 1,
  "clientTiming": {
    "receiveMs": 900,
    "parseEndMs": 915,
    "srcStartMs": 920,
    "loadCallbackMs": 998
  }
}
```

各値は端末のC0を基準とする経過時間である。C5の経過時間は既存の `firstImageMs` を使い、同じ時刻を重複して測らない。
この通知の送信・サーバーでの受領にかかった時間はLCPに加算しない。通知受領時刻を端末の描画時刻として代用しない。
最初の描画が確定した後に、別画像の記録で上書きしない。

## サーバーでの結合と算出

1. `trial:start` 受信時に、試行のサーバー基準時刻を確定する。
2. ページ取得・全画像の生成時に、共通境界と画像別境界をメモリへ記録する。
3. `trial:metric` の受信時に、同じ `trialId` の記録へ端末データを保存する。
4. `firstImageIndex` を使って画像別境界を選択する。最初の送信画像とは限らない。
5. 選択した画像について、サーバー内7区間と端末内4区間を計算する。
6. ①＋⑨を下式で計算し、12項目の内訳にする。
7. 既存の試行終了・失敗処理で、DBへ記録をまとめて保存する。

```text
LCP = firstImageMs
server_elapsed_ms = S7(firstImageIndex) − S0
client_elapsed_ms = C5(firstImageIndex) − C1(firstImageIndex)

network_residual_ms = LCP − server_elapsed_ms − client_elapsed_ms

LCP = network_residual_ms + サーバー内7区間 + 端末内4区間
```

①＋⑨の表示名は「要求・画像伝達等（差分）」とする。
純粋なネットワーク時間ではなく、要求生成・送受信キュー待ち・WebSocket内部処理・受信イベント実行までの待ちなどを含む。
計測点を結ぶ経過時間の分割であり、各機器のCPU使用時間の合計ではない。

端末の最初の描画通知は、サーバーが後続画像を生成している間に届く場合がある。
受信時にはメモリへ保持し、DB保存・試行の進行管理は既存の終了条件で行う。
S7は通知が返る前に画像番号とともに登録しておく。

上の端末例で、サーバー内経過時間が700msなら、端末受信後は100ms、差分は200msとなる。
サーバー区間の合計700msと端末区間の合計100ms、差分200msを足すと、LCPの1000msになる。

## DB・CSVへの保存

既存の `evaluation.sqlite` に次の2テーブルを追加する。保存先を端末側に分散しない。

| テーブル         | 単位・主な項目                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| timing_events    | `trial_id, source, image_index, event_name, elapsed_ms`。元の境界時刻を保存する                               |
| trial_breakdowns | `trial_id` を主キーに、対象画像番号、12区間、サーバー内合計、端末内合計、計測バージョン、状態、理由を保存する |

`timing_events` の主キーは `(trial_id, source, image_index, event_name)` とする。
`source` は `server` または `client`。`image_index = 0` は試行共通境界とし、画像別境界は既存の1以上の画像番号を使う。
両テーブルとも `trial_id` で既存の `trials` と結合し、そこからサイト・通信条件・アクセス回数を取得する。
境界時刻は各sourceのローカル基準からの経過時間なので、異なるsourceの行を混ぜた時刻順比較はしない。

原記録・算出結果・既存の試行結果を、試行終了時の同一トランザクションで保存する。
途中失敗時も取得済みの境界と結果を保存する。
既存の `measurements.csv` に12区間と計測状態を末尾追加し、1アクセスにつき1行に全データを集約する。
既存の列の意味は変更しない。区間の欠測は空欄とし、実測の0msと区別する。

## measurements.csvのカラム案

1行は1アクセスとする。候補画像が複数あっても、このCSVの行数を候補数だけ増やさない。
内訳に使う画像は既存の `first_image_index` で示し、`first_image_ms` を12区間の合計とする。
`lcp_images_ms` は全候補の描画完了まで、`viewport_ms` はビューポート描画完了までの時間なので、12区間の合計先にはしない。

既存の17列は名称・並び順を維持する。

```text
evaluation_id, url, charles_profile, trial_id, phase, visit_index,
final_url, status, first_image_ms, lcp_images_ms, viewport_ms,
all_images_ms, first_image_index, image_count, lcp_image_count,
error, navigation_ms
```

既存列の末尾に、以下の順番で18列を追加し、全35列とする。
この18列は12個の区間値と6個の補助情報である。CSVの区間カラムには番号を付け、SQLite内では番号なしのカラム名を維持する。

| 順序 | カラム名                         | 型             | 内容                                                                                    |
| ---- | -------------------------------- | -------------- | --------------------------------------------------------------------------------------- |
| 18   | first_image_kind                 | 文字列・NULL可 | 最初に描画した画像の種類。`lcp` または `viewport`。サーバーの画像番号別記録から取得する |
| 19   | breakdown_version                | 整数           | 区間定義・計算方法のバージョン。今回の定義は1                                           |
| 20   | ①＋⑨_network_residual_ms         | 実数・NULL可   | ①＋⑨。要求・画像伝達等の差分値                                                          |
| 21   | ②_server_request_ms              | 実数・NULL可   | ②。サーバーの要求受信処理開始からgoto直前                                               |
| 22   | ③_server_navigation_ms           | 実数・NULL可   | ③。goto直前から解決直後                                                                 |
| 23   | ④_server_candidate_info_ms       | 実数・NULL可   | ④。goto解決直後から候補情報の取得・保存等の完了                                         |
| 24   | ⑤_server_until_target_capture_ms | 実数・NULL可   | ⑤。候補情報の準備完了から対象画像の撮影直前。先行画像の処理も含む                       |
| 25   | ⑥_server_capture_ms              | 実数・NULL可   | ⑥。対象画像のscreenshot直前から解決直後                                                 |
| 26   | ⑦_server_compression_ms          | 実数・NULL可   | ⑦。対象画像の撮影完了から縮小・圧縮処理完了                                             |
| 27   | ⑧_server_payload_ms              | 実数・NULL可   | ⑧。圧縮完了からJSON化を終えて送信する直前                                               |
| 28   | ⑩_client_json_parse_ms           | 実数・NULL可   | ⑩。対象画像の端末受信処理開始からJSON解析完了                                           |
| 29   | ⑪_client_image_prepare_ms        | 実数・NULL可   | ⑪。JSON解析完了からimage.src設定直前                                                    |
| 30   | ⑫_client_load_wait_ms            | 実数・NULL可   | ⑫。image.src設定直前からloadコールバック開始                                            |
| 31   | ⑬_client_canvas_ms               | 実数・NULL可   | ⑬。loadコールバック開始からdrawImage直後                                                |
| 32   | server_elapsed_ms                | 実数・NULL可   | サーバーの要求受信処理開始から対象画像の送信直前までの経過時間                          |
| 33   | client_elapsed_ms                | 実数・NULL可   | 対象画像の端末受信処理開始からdrawImage直後までの経過時間                               |
| 34   | breakdown_status                 | 文字列         | `complete / partial / invalid / not_measured`                                           |
| 35   | breakdown_error                  | 文字列・NULL可 | 内訳が不完全・不正・未実施である理由。正常時はNULL                                      |

`server_elapsed_ms` と `client_elapsed_ms` は、それぞれサーバー内7区間・端末内4区間に一致する確認用の値であり、12区間へ追加して合算しない。
`first_image_kind` と `first_image_index` は同じ画像を示す。画像番号だけでは候補画像かビューポート画像か読み取りにくいため、種類も明示する。
既存の `navigation_ms` と新しい `③_server_navigation_ms` は、再アクセスでは同じ境界の値になる。初回は既存の列を従来どおりNULLとし、新しい列には参考用の区間値を保存する。

| breakdown_status | 意味                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| complete         | 12区間すべてを算出でき、対象画像・境界順序・非負性などの検証が通っている |
| partial          | 計測は実施したが、一部の境界や端末からの返却データが欠けている           |
| invalid          | 負の残差、境界順序の不整合、対象画像の不整合などがある                   |
| not_measured     | アクセス自体のスキップなど、内訳計測を開始していない                     |

`status` と `breakdown_status` は別に判定する。
たとえば対象画像の内訳が揃った後に後続画像で失敗した場合、`status = failed`、`breakdown_status = complete` となり得る。
正式なLCP分析に採用する際は、内訳の完全性に加えて、既存の全LCP候補描画確認条件も使う。

`breakdown_error` は `missing_client_timing`、`missing_server_marks`、`non_monotonic_marks`、`negative_network_residual`、`trial_skipped` などの固定コードを使う。
既存の `error` はアクセス全体のエラーとして維持する。

数値の例として、次の12区間なら `first_image_ms = 1000` となる。

| 項目                             | ms  |
| -------------------------------- | --- |
| ①＋⑨_network_residual_ms         | 200 |
| ②_server_request_ms              | 5   |
| ③_server_navigation_ms           | 600 |
| ④_server_candidate_info_ms       | 5   |
| ⑤_server_until_target_capture_ms | 40  |
| ⑥_server_capture_ms              | 25  |
| ⑦_server_compression_ms          | 15  |
| ⑧_server_payload_ms              | 10  |
| ⑩_client_json_parse_ms           | 15  |
| ⑪_client_image_prepare_ms        | 5   |
| ⑫_client_load_wait_ms            | 78  |
| ⑬_client_canvas_ms               | 2   |

このとき確認用の `server_elapsed_ms = 700`、`client_elapsed_ms = 100` であり、これらをさらに足すことはしない。
生の境界時刻は `timing_events` に残し、通常のCSVでは区間値だけを扱う。

## summary.csvのカラム案

既存の11列を維持し、内訳分析用に次の14列を末尾追加する案とする。

- `breakdown_complete_count`: 既存のLCP採用条件と `breakdown_status = complete` の両方を満たした再アクセス数。
- `mean_lcp_for_breakdown_ms`: 上記の同じアクセス集合における `first_image_ms` の平均値。
- 12区間それぞれの平均値: 番号を先頭に置き、その後ろに `mean_区間名` を続ける。例は `①＋⑨_mean_network_residual_ms`、`⑥_mean_server_capture_ms`、`⑫_mean_client_load_wait_ms`。

初回アクセスは参考値のため集計から除く。
既存の正式な中央値と条件をそろえ、初回成功かつ指定の再アクセスn件すべてが採用可能な場合だけ平均値を出す。不足時は件数だけを出し、平均値はNULLとする。
既存のLCP中央値と、内訳用の平均LCPを明確に分ける。

正式なLCP中央値の採用条件は従来どおりとする。
最初の画像を描画できても全LCP候補の描画確認前に失敗した場合は、区間の生データを残しつつ、既存条件を満たさないLCPを正式集計に混ぜない。
区間ごとの中央値の和はLCP中央値に一致しない。合計が一致する集約図を作る場合は、全区間が有効な同じアクセス集合で平均値を計算する。

## 整合性・欠測の扱い

- 元の試行状態と、内訳計測の状態を分ける。内訳は `complete / partial / invalid / not_measured` を持つ。
- 時計の精度により0msになる区間を許容し、有限・非負・境界順序を検証する。
- 古いtrialId、未送信の画像番号、重複通知は既存のプロトコル検証と併せて扱う。
- 端末の境界は `0 <= C1 <= C2 <= C3 <= C4 <= firstImageMs` を検証する。
- サーバー共通境界と対象画像の境界の順序、および各区間の和とローカル全体経過時間の一致を検証する。
- 記録欠損時は分かる区間だけを保存し、計算できない残差はNULLにする。
- 残差が負になっても0に補正しない。元の値と理由を保存し、内訳は `invalid` とする。
- 内訳だけの欠測・不整合によって、従来のLCP・navigation_msなどの取得済み結果を破棄しない。
- 算出した残差を含む総和は定義上LCPに一致するため、この一致だけを正しさの検証にしない。画像ID・境界順序・独立したローカル経過時間も確認する。

## 実装対象と検証

| ファイル                       | 変更内容                                                           |
| ------------------------------ | ------------------------------------------------------------------ |
| src/evaluation/protocol.ts     | `trial:metric` の拡張、計測データ型・検証、結果の内訳情報          |
| src/evaluation/index.ts        | JSON解析前の受信時刻、サーバー境界、画像別記録、端末データとの結合 |
| src/client/evaluation/index.ts | JSON解析前後・src設定前・load冒頭・描画直後の時刻、通知への同梱    |
| src/evaluation/store.ts        | 原記録と内訳テーブル、試行結果との一括保存・取得                   |
| src/evaluation/report.ts       | measurements.csvの内訳列追加                                       |
| evaluation/README.md           | 計測区間、差分値の意味、保存項目の説明                             |

実装時には次のケースを検証する。

1. 与えた境界から各区間・残差を算出し、0ms・小数値・NULL・負の残差を正しく扱う。
2. 2枚目の送信画像が先に描画された場合と、ビューポート画像が先に描画された場合に、正しい画像番号を採用する。
3. 対象画像より前の処理を⑤に含め、対象画像より後の画像処理を内訳に加えない。
4. タイムアウト・切断・一部画像失敗でも取得済みの区間と既存の有効な計測値を保存する。
5. DBの原記録から内訳を再計算でき、CSVの同じtrialIdの行に一致する。
6. 正常な複数画像の表示と既存の評価完了条件・中央値が維持される。
