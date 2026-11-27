# 儲存：SQLite 加 Drizzle ORM

狀態：accepted，2026-11-27。

## 背景

delos 要存 token 雜湊、機器、工作、事件紀錄與待回答的決策和核准。舊程式用 `bun:sqlite` 直接寫 SQL，並在啟動時用程式檢查欄位、補 `ALTER TABLE`。使用者觀察到 agent 很喜歡寫 raw SQL，而且預期專案會變大。2026-11-27 與使用者討論後決定改用 ORM。

## 決定

1. **資料庫維持 SQLite**，用 Bun 內建的 `bun:sqlite` 當 driver。
2. **用 Drizzle ORM**：`drizzle-orm` 0.45.4（2026-11-27 的 `latest`），透過官方的 `drizzle-orm/bun-sqlite` driver。不用 1.0 beta。
3. **migration**：
   - 用 `drizzle-kit` 0.31.11（devDependency）從 schema 產生 SQL migration 檔，產生的檔案納入 Git，review 時看得到實際的 SQL。
   - 啟動時用 `drizzle-orm/bun-sqlite/migrator` 依序套用。不在程式裡手寫 `ALTER TABLE`。
   - migration 檔產生後不手改；需要調整就改 schema 再產生一次。
4. **Drizzle 只能出現在儲存層**（`src/store/`，見 [layers.md](layers.md)）。儲存層對外只提供函式，回傳 contract 型別，不回傳 Drizzle 的型別或 query builder。
5. **zod 仍然要用**：
   - JSON 欄位讀出來時用 zod 驗證。
   - 資料列轉成 contract 型別時，ID 這類 branded type 由 contract 的 schema 產生。
6. **不寫 raw SQL**。Drizzle 表達不了的查詢，要寫 `sql` template 時一律用參數綁定，並在程式註解寫明原因。
7. **檔案型資料庫**開啟時設定 `journal_mode = WAL`、`busy_timeout`、`foreign_keys = ON`；路徑由設定檔指定，一律是絕對路徑。

## 理由

- **專案預期會變大**：資料表會變多、會有 join，型別安全的 schema 能讓欄位名稱打錯、型別不符這類錯誤在編譯時就被抓到。
- **migration 有工具產生**：schema 是唯一來源，migration 由工具產生並納入 review，不靠 agent 手寫。
- **Drizzle 官方支援 `bun:sqlite`**：不用換 driver，跟「只支援 Bun」一致。
- **集中在儲存層**：之後換資料庫或改儲存方式，只動這一層。

## 被否決的選項

- **raw SQL 加上集中在 store 模組、zod 驗證每一列、編號的 migration 檔**：資料表少的時候最簡單。使用者預期專案會變大，欄位名稱靠測試才抓得到錯，成本會越來越高。
- **Drizzle 1.0 beta**：API 還在變。
- **Kysely 等 query builder**：型別安全，但沒有內建 schema 與 migration 產生；`bun:sqlite` 要靠社群的 dialect。

## 要注意

- agent 常憑記憶寫出 Drizzle 舊版或 1.0 beta 的 API。實作時一律以安裝的版本與官方文件為準（`cyclades-implementation` skill 第 0 節）。
- 使用者想用 Redis 的地方是記憶模組的短期記憶，不是 delos 的儲存，見 `docs/open-questions.md`。
