# ARCHITECTURE.md —— 内部技术对齐文档

> 本文件是团队协作的唯一技术契约说明。改动模块职责或数据格式前，先改这里，再改代码，并在 `作品集/Eval_Log.md` 记一笔。
> 数据结构的权威定义永远是 `app/contracts.py`，本文只做说明。

---

## 1. 产品一句话

**一个贴着屏幕边缘的悬浮球，用户自己翻系统页面、自己看屏幕，它负责"看一眼、记下来、跟 Excel 台账对一遍、把不一致的地方点出来"。**

不做的事（明确排除，别再往回加）：
- 不自动操作网页、不模拟点击、不自动翻页、不爬接口
- 不后台常驻抓屏偷看（只在用户主动触发时才截图）
- 不改用户的原始台账文件（只读，差异另存）

---

## 2. 运行形态

```
┌──────────────┐        用户手动截屏           ┌──────────────────┐
│  tkinter UI  │ ──────────────────────────▶  │  屏幕图片 PNG     │
│  悬浮球/面板  │                              └────────┬─────────┘
│              │                                       │
│              │         ◀─────────── 结构化表格 ──────┘
│              │                       (GridTable)
│              │  ┌────────────────────────────────────────────┐
│              │  │  ocr 模块: 截屏 → WinRT OCR → 版面重建      │
│              │  └────────────────────────────────────────────┘
│              │
│              │  ┌────────────────────────────────────────────┐
│              │  │  io 模块: 读 Excel 台账 → WorkOrder 列表    │
│              │  └────────────────────────────────────────────┘
│              │
│              │  ┌────────────────────────────────────────────┐
│              │  │  core 模块: 归一化 + 匹配 + 差异分类        │
│              │  └────────────────────────────────────────────┘
└──────────────┘
        │
        ▼
  ReconcileResult → 面板展示 / 导出差异报告
```

---

## 3. 目录与职责边界（**严格不要越界写别人的目录**）

```
工作脚本/
├── app/
│   ├── contracts.py          【Lead 独占】数据契约，谁都不许改
│   ├── config.py             【Lead 独占】配置加载（列别名、阈值、路径）
│   ├── main.py               【Lead 独占】入口，串起所有模块
│   ├── ui/                   【Lead 独占】
│   │   ├── floating_ball.py      悬浮球窗口（无边框/置顶/拖动/吸边）
│   │   ├── panel.py              展开面板（结果列表/按钮/状态）
│   │   ├── region_picker.py      全屏框选截图
│   │   └── theme.py              配色与字体
│   ├── ocr/                  【T1 ocr-screen 独占】
│   │   ├── __init__.py
│   │   ├── capture.py            截图（全屏/区域）
│   │   ├── winrt_bridge.py       调 PowerShell 5.1 跑 WinRT OCR
│   │   ├── ensemble.py           自适应放大 + 分条识别 + 多遍投票（识别质量核心）
│   │   ├── layout.py             版面重建：OcrLine → GridTable
│   │   └── extract.py            从 GridTable 抽 WorkOrder 列表
│   │       （注意：extract_orders() 返回 (list[WorkOrder], list[str])，
│   │         warnings 与结果一起返回，不要写成只返回列表）
│   ├── core/                 【T2 excel-core 独占】
│   │   ├── __init__.py
│   │   ├── normalize.py          字段归一化（工单号 C→0、电话去符号…）
│   │   ├── session.py            多页累积：按归一化工单号合并每次识别结果
│   │   ├── reconcile.py          主核对流程，产出 ReconcileResult
│   │   └── report.py             导出差异报告（xlsx / csv）
│   └── io/                   【T2 excel-core 独占】
│       ├── __init__.py
│       └── ledger.py             台账读取（表头探测 + 列映射 + WorkOrder）
├── tools/                    【T1 独占】独立可跑的调试小脚本
├── tests/                    【T3 docs-eval 独占】测试与夹具
├── vendor/                   openpyxl（已内置，禁止改）
├── assets/                   图标等
└── config/                   用户配置 json 样例
```

`生成产物/` 放运行结果（示例台账、报告、截图、打包件）；`作品集/` 放三份文档。

---

## 4. 环境事实（已验证，别再试错）

| 项 | 结论 |
|---|---|
| 网络 | **完全离线**，pip / pypi / 镜像全部不通。禁止任何 `pip install` |
| Python | `D:\python.exe` = 3.13.2，**带 tkinter**、有 Pillow、没有 openpyxl。工作区自带的 3.13.12 嵌入式版**没有 tkinter**，只能跑单测、不能跑界面 |
| openpyxl | 已 vendor 到 `工作脚本/vendor/`，用 `sys.path.insert` 引入即可 |
| GUI | **tkinter 8.6 内置可用**，不需要也不允许装 PySide/PyQt |
| 截图 | `PIL.ImageGrab` 可用 |
| OCR | **Windows 内置 WinRT `Windows.Media.Ocr`，简体中文可用**，必须经 `powershell.exe`(5.1) 调用，pwsh 7 不支持 WinRT |
| OCR 性能 | 引擎预热后单次 ~76ms；进程启动 ~1~2s → 用**常驻 worker 进程**摊薄 |
| 屏幕 | 1707×1067 逻辑分辨率（有 DPI 缩放），必须 `SetProcessDPIAware()` |
| OCR 上限 | `MaxImageDimension = 10000` |

### 已验证的 WinRT 调用要点（踩过的坑）

1. `GetFileFromPathAsync` 在本机**不稳定**，改用同步读文件 + `[System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream()`。
2. `Await` helper 里 `AsTask.MakeGenericMethod(...).Invoke($null, @($op))`，**传的必须是异步操作对象本身**，不能传 stream。
3. 必须 `Add-Type -AssemblyName System.Runtime.WindowsRuntime`。
4. OCR 返回的是 `Lines[]`，每行有 `Words[]`，每个 word 有 `BoundingRect`。**没有表格结构**，行列全靠坐标聚类重建。

---

## 5. 模块接口（每个模块必须提供、且必须只用契约类型）

### 5.1 `app/ocr/capture.py`

```python
def set_dpi_aware() -> None: ...
def grab_fullscreen() -> tuple[PIL.Image.Image, str]:      # (图片, 保存路径)
def grab_region(box: tuple[int,int,int,int]) -> tuple[Image, str]: ...
def save_capture(img, out_dir: str, tag: str = "") -> str:  # 返回文件绝对路径
```

约定：`box = (left, top, right, bottom)`，物理像素。

### 5.2 `app/ocr/winrt_bridge.py`

```python
class OcrBridge:
    def __init__(self, ps1_path: str | None = None, timeout: float = 20.0): ...
    def recognize(self, image_path: str) -> OcrResult: ...
    def warmup(self) -> bool: ...      # 预先拉起 worker / 预热引擎
    def close(self) -> None: ...
```

要求：
- 读不到 / 引擎失败 → 抛 `OcrError`（自定义异常，带中文 message），**不要返回空结果冒充成功**
- `OcrResult.engine` 填 `"Windows.Media.Ocr/zh-Hans-CN"`
- `warnings` 里记录降级信息（如"图片过大已缩放"）

### 5.3 `app/ocr/layout.py`

```python
def build_grid(ocr: OcrResult, expected_columns: int | None = None) -> GridTable: ...
def detect_header(grid_rows: list[TableRow], mapping: ColumnMapping) -> tuple[TableRow|None, list[str]]: ...
```

要求：
- y 聚类阈值 = 行高的 0.6 倍左右，x 聚类要能容忍相邻列粘连
- 表头没识别到 → `headers=[]`、`confidence` 降低、写 warning，**不要抛异常**
- 必须能在"无表头"（只截到数据区）的情况下尽量按 x 位置稳定分列

### 5.4 `app/ocr/extract.py`

```python
def extract_orders(grid: GridTable, mapping: ColumnMapping, source: str = SRC_SYSTEM) -> list[WorkOrder]: ...
```

要求：
- 用 `mapping` 把表头映射到逻辑字段；表头缺失时尝试"工单号像什么"启发式（形如 GB/GD/20241126xxxx/纯数字长串）
- 抽不出来的行 → 丢弃但要记 warning，别产生垃圾 WorkOrder
- `confidence` 反映该行可靠度

### 5.5 `app/io/ledger.py`

```python
@dataclass
class LedgerInfo:
    path: str; sheet: str; header_row_index: int
    columns: dict[str, int]     # 逻辑字段 → 列下标(0-based)
    rows: list[WorkOrder]       # source=SRC_LEDGER
    warnings: list[str]

def read_ledger(path: str, sheet: str | None = None,
                mapping: ColumnMapping | None = None) -> LedgerInfo: ...
def list_sheets(path: str) -> list[str]: ...
```

要求：
- 自动找表头行（扫描前 10 行，命中别名最多者）
- **只读**，绝不写回原文件
- 空行/合并单元格/前导空格要处理
- 支持 .xlsx；.xls 若 xlrd 可用则尝试，否则给明确中文错误

### 5.6 `app/core/normalize.py`

```python
def normalize_order_id(s: str) -> str: ...     # OCR 噪声修正 + 大写去空格
def normalize_phone(s: str) -> str: ...
def normalize_text(s: str) -> str: ...
def similarity(a: str, b: str) -> float: ...   # 0~1
```

关键规则（12345 工单场景）：
- 工单号常见 OCR 误识：`0`↔`O`/`C`、`1`↔`l`/`I`、`8`↔`B`、`5`↔`S`、`2`↔`Z`、`6`↔`G`
- 主键归一化策略：**保留字母前缀 + 数字主体**，数字段做 0/O/C 之类的收敛
- 电话：去掉空格、`-`、`+86`、括号；保留 7~11 位

### 5.7 `app/core/reconcile.py`

```python
def reconcile(system_orders: list[WorkOrder], ledger_orders: list[WorkOrder],
              mapping: ColumnMapping | None = None,
              cfg: dict | None = None,
              ledger_path: str = "",
              ledger_sheet: str = "",
              defer_missing_in_system: bool = False) -> ReconcileResult: ...
```

算法要求（分三档，从硬到软）：
1. **精确匹配** order_id 完全相等
2. **归一化匹配** normalize 后相等
3. **高置信模糊匹配** 工单号相似度 ≥0.85，或 电话完全相等 + 事项相似度 ≥0.6，1:1 贪心分配
4. 剩下没配上的：系统侧 → `DIFF_MISSING_IN_LEDGER`；台账侧 → `DIFF_MISSING_IN_SYSTEM`
5. 配上但字段不一致（状态/负责人/事项）→ `DIFF_FIELD_MISMATCH`，附 `FieldDelta`
6. 匹配信心不足（0.6~0.85）→ `DIFF_AMBIGUOUS`，不硬判

`defer_missing_in_system=True`（翻页过程中）时，第 4 步的台账侧**不产出差异**，
只累加 `stats.pending_missing_in_system` 并给一条"还没翻完"的 warning；
用户点「都翻完了」后用 `False` 重算，才真正判定忘删。

输出必须填满 `ReconcileStats`（含 `pending_missing_in_system`），`suggestion` 给人话（"建议在台账第 X 行补录"）。

### 5.8 `app/core/report.py`

```python
def export_xlsx(result: ReconcileResult, out_path: str) -> str: ...
def export_csv(result: ReconcileResult, out_path: str) -> str: ...
def summary_text(result: ReconcileResult) -> str: ...   # 面板底部一句话
```

xlsx 要求：三个 sheet（漏录/忘删/忘标注分开放）+ 按类型染色 + 列宽自适应。

### 5.9 UI 侧（Lead 自己实现）

`app/ui/*` 与 `app/main.py`。对外只暴露：

```python
# main.py
class App:
    def __init__(self, cfg: dict): ...
    def run(self) -> None: ...
```

---

## 6. 线程模型（重要，tkinter 单线程）

- tkinter 主线程只做 UI。
- 截屏+OCR、读 Excel、核对 → 全部丢到 `threading.Thread`，结果用 `queue.Queue` 回传，主线程 `after(50, pump)` 轮询。
- **禁止**在子线程里直接碰 tkinter 控件。
- OCR worker 子进程的生命周期由 `OcrBridge` 管理，退出时确保 kill（`atexit` + 面板关闭钩子）。

---

## 7. 失败与降级原则

1. 任何一个模块炸了，UI 必须还能活着并显示中文原因，而不是白屏/闪退。
2. 没有 OCR 结果 ≠ 一切正常。必须显式区分"识别为空"和"核对无差异"。
3. 识别质量差时主动提示"截图范围可能不对，建议重新框选"，而不是给出一堆假差异。
4. 所有异常写 `生成产物/logs/app.log`（滚动，最多 5 个文件 × 1MB）。

---

## 8. 提交前自检清单

- [ ] 只 import 了标准库 + Pillow + vendor 的 openpyxl（**不需要 numpy/pandas**）
- [ ] 没有写别人的目录
- [ ] 用契约里的类型进出，没自造平行结构
- [ ] 异常路径有中文提示
- [ ] 在本机能跑通（`D:\python.exe run.py`；`app/main.py` 用包内相对导入，不能直接运行）
- [ ] 单元测试全绿（`D:\python.exe -m unittest discover -s tests -p "test_*.py"`）

---

## 9. 浏览器扩展版（`扩展/`）

与桌面版**共用一套判定规则**，不共用运行环境。

```
扩展/
  manifest.json        MV3；permissions = activeTab + scripting + storage（不加 host_permissions）
  src/background.js    点图标 → executeScript 注入 FILES → 调 __GONGDAN_ASSIST.start()
  src/core/normalize.js   ←→ app/core/normalize.py      逐项对照 76 项
  src/core/xlsx.js        零依赖 xlsx 解析（ZIP 目录 + DecompressionStream）
  src/core/ledger.js      ←→ app/io/ledger.py           }
  src/core/columns.js     列配对 + 逐列判等（桌面版无对应，扩展独有）
  src/core/session.js     翻页/滚动累积：软键、重复编号、规范列布局（扩展独有）
  src/core/reconcile.js   ←→ app/core/reconcile.py      } 逐项对照 34 项
  src/core/diagnose.js    本地可解释 AI 质量诊断（风险分 / 原因 / 动作）
  src/core/report.js      ←→ app/core/report.py         6 个 sheet（含 AI诊断），openpyxl 校验
  src/page/scan.js        在 DOM 里找工单表格（表头关键词 + 列形态 + 分页信息）
  src/page/ui.js          Shadow DOM 面板（.:host 隔离，宿主 pointer-events:none）
  src/page/main.js        状态机：台账 / 主表锁定 / 会话累积 / 防抖+滚动监听 / AI 诊断 / 导出
  _dev/                   测试专用，一律不打包（见 tools/pack_ext.py 的白名单）
```

### 与桌面版一致的硬规则

- 三类差异 + 存疑 + 待确认的定义不变；
- `deferMissingInSystem`：未点「都翻完了」只计数不下结论；
- 工单号匹配只允许"归一化后相等"或"OCR 形近字符差异"，`why === "id_weak"` 永不配对。

### 列配对层（`columns.js`，扩展独有）

桌面版（OCR）比的是固定四类字段，因为 OCR 出来的只有这些语义能可靠对齐；
扩展读的是 DOM，拿到的是**整行原始单元格**，所以可以比任意列。

```
parseRows()          每行多带一个 cells: string[]（整行原值，下标与表头对齐）
        ↓
columnMeta(rows,h)   每列算出：表头名 / 语义角色 / 值类型 / 填充率 / 唯一率 / 样本值
        ↓
pairColumns(系统列, 台账列)
  1 同义列名（两边都认出 phone/status/owner/subject）
  2 表头去掉括号备注后一字不差
  3 表头相似 ≥0.78 且值类型一致
  4 列名不像但值重叠 ≥50%（phone/number/date/short/code，长文本不猜）
  配不上 → sysOnly / ledOnly，只提示"没比"
        ↓
compareValues(a, b, type)  数字/日期归一化；电话/编码严格；短文本 0.9；长文本 0.5
```

**角色只在两边都认出且同类时才启用**（走老的语义规则：状态按等价、负责人容错 0.6、电话严格）。
只有一边认得出时一律走通用逐列比——否则会去读对侧不存在的字段，差异被静默吞掉（E37 的坑）。

**兼容策略**：`reconcile()` 不传 `columnPairs` 时完全走老的四类字段逻辑；传了空数组 `[]` 表示“通用模式但一列没配上”，必须真的不比内容。
桌面版与一致性测试都走这条，所以通用化没有改动它们的行为（`generic_parity_test.js` 专门守这一点）。

### 扩展特有的两点

1. **注入时机**：`activeTab` 意味着必须由用户手势触发，所以只能走 `action.onClicked`。
   已注入过则 `toggle()`，不重建面板。
2. **页面监听**：`MutationObserver` + 捕获阶段 `scroll` + 700ms 防抖；
   页面指纹包含表头和所有单元格内容，编号没变但状态变了也要重算。

### 测试入口

| 命令 | 覆盖 |
|---|---|
| `powershell -File 工作脚本/打包扩展.ps1` | 打包（只带运行文件，排除 `_dev`） |
| `node _dev/parity_test.js` | normalize 76 项与 Python 一致 |
| `node _dev/reconcile_test.js` | 核对结果 34 项与 Python 一致 |
| `node _dev/near_id_test.js` | 工单号边界（只差一位数字不匹配） |
| `node _dev/columns_test.js` | 列配对与判等（表头/类型/值/配对，42 项） |
| `node _dev/generic_parity_test.js` | 通用模式 vs 老模式，12345 数据逐条等价 |
| `node _dev/accuracy_regression_test.js` | 状态/行序/软键/重复编号/横滑/表头/AI 诊断（37 项） |
| `node _dev/e2e_accumulation.js 9243` | 真实 Edge：翻页累积 + 左右滑动拼列（11 项） |
| `node _dev/e2e_inventory.js 9223` | 真实 Edge：任意表格（库存表）全流程 |
| `node _dev/xlsx_test.js` / `report_test.js` | 解析 105 格 / 报告 5 sheet |
| `node _dev/e2e.js 9223` | 真实 Edge 全流程（需本地测试页 + 调试端口） |
| `node _dev/panel_test.js 9223` | 面板不挡按钮：hit-test + 拖动 + 收起 + 位置记忆 |
