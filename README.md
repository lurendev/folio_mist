# Folio Mist · 书籍雾化器 v0.3

把一本书的句子一个字一个字“雾化”成空气。文字从雾化器升起，在顶部形成慢速的多层积烟，左右两侧缓慢铺展；书架、书籍导入和阅读进度由本地 Node 后端持久化保存。

## 功能

- 雾化舞台：中文文字粒子上升、顶部分层、左右烟道慢速扩散。
- 日间 / 夜色模式切换。
- 书架选择书籍；雾化时左下角同步显示当前句子。
- 雾化器机身显示当前书籍名：`《书名》`。
- 左侧“导入书籍”面板：
  - 支持本地 `.txt` / `.md` / `.epub` / `.pdf` 文件，也可直接粘贴正文。
  - TXT 自动识别 UTF-8 / GBK 编码；Markdown 会去除标题、链接等标记。
  - EPUB 按目录顺序抽取正文；PDF 抽取文字型 PDF 内容（扫描版需先 OCR）。
  - 后端自动按句号、问号、分号、换行等分句。
  - 自动计算剩余文字数、估算页数，并生成首句引文。
- 本地持久化：
  - 书籍列表。
  - 剩余文字 / 剩余页数。
  - 每本书已雾化时间。
  - 上一次选中的书。
- 控制项：雾量、雾化速度、背景音乐、重新装满当前书。
- 手机端：书架可折叠（≤1024px 默认收起，点右上箭头展开），雾化舞台在首屏直接可见；文字粒子已适配移动端。

## 启动

推荐使用内置后端启动，这样导入和进度才会持久化：

```powershell
node server.js
```

默认地址：

```text
http://localhost:4173
```

启动时终端会同时打印局域网地址（如 `http://192.168.x.x:4173`），手机连到同一 Wi-Fi 后直接打开即可访问。若 Windows 防火墙提示，需允许 Node.js 专用网络入站。

如果端口被占用，可以换端口启动：

```powershell
$env:PORT = "4174"
node server.js
```

后端没有第三方依赖，只需要本机安装 Node.js。

> 注意：不要只用 `npx serve` 这类纯静态服务器打开。静态模式只能预览，无法导入书籍，也无法保存进度。

## Docker 部署

镜像已发布到 Docker Hub：

```text
lurendev/book-wuhuaqi:0.3
```

直接运行（数据保存在挂载的卷里）：

```powershell
docker run -d --name book-wuhuaqi -p 4173:4173 -v book-wuhuaqi-data:/data lurendev/book-wuhuaqi:0.3
```

本地构建镜像：

```powershell
docker build -t lurendev/book-wuhuaqi:0.3 .
docker push lurendev/book-wuhuaqi:0.3
```

镜像内数据目录统一为 `/data`（通过 `FOLIO_DATA_DIR` 环境变量指定），所有书库和进度都写在这里，本地开发时的 `data/` 目录不会打入镜像。

## Sealos 部署（数据持久化）

在 Sealos 的「应用管理」中创建应用时按下表配置：

| 配置项 | 值 |
| --- | --- |
| 镜像 | `docker.io/lurendev/book-wuhuaqi:0.3` |
| 暴露端口 | `4173`（开启公网访问） |
| 挂载持久卷 | 挂载路径填 `/data`，容量按需（1Gi 起步即可） |

关键点：**把持久卷（PVC）挂载到容器的 `/data` 路径**。容器内程序通过 `FOLIO_DATA_DIR=/data` 读写数据，重启、扩缩容或重新部署后书库和阅读进度都不会丢失。如果不挂卷，数据只会存在容器临时层里，重建容器即丢失。

容器自带健康检查（`GET /api/library`），无需额外配置探针。

## 数据保存位置

首次通过后端访问页面时，前端会把内置种子书提交给后端；后端会生成：

```text
data/
├── library.json          # 书单+进度索引（只有几 KB）
└── books/<id>.json       # 每本书的正文，导入时写一次
```

索引文件结构大致是：

```json
{
  "books": [
    {
      "id": "prince",
      "title": "小王子",
      "author": "安托万·德·圣-埃克苏佩里",
      "words": 32800,
      "pages": 320,
      "originalWords": 32800,
      "originalPages": 320,
      "elapsed": 12
    }
  ],
  "selectedId": "prince"
}
```

- `words` / `pages`：当前剩余文字 / 页数。
- `originalWords` / `originalPages`：初始文字 / 页数。
- `elapsed`：当前书的已雾化秒数。
- `selectedId`：上次选中的书。
- 每本书的正文（分句列表）单独存在 `data/books/<id>.json`，雾化过程中不会重写。

这样设计后，雾化过程中的进度保存只读写几 KB 的索引文件，不会再重写所有书的全文。

### 旧数据自动迁移

如果你以前用过单文件版本（`library.json` 里包含 `fragments`），首次请求会自动拆分：每本书的全文写入 `data/books/<id>.json`，索引文件瘦身。数据不会丢失，无需手动处理。

前端会在雾化过程中自动保存，也会在切换书籍、暂停完成、重置和页面关闭时保存。

### 重置数据

关闭后端后删除整个 data 目录即可恢复到内置种子书：

```powershell
Remove-Item -Recurse -Force data
```

再次刷新页面时，会重新生成初始书库。

Docker / Sealos 环境下重置数据，删除对应的持久卷（`docker volume rm book-wuhuaqi-data` 或在 Sealos 里清空 `/data`）即可。

> 如果刷新后进度总是丢失，说明你打开的是纯静态页面（没有后端）。页顶会出现红色提示条；请先停掉旧的静态服务，再运行 `node server.js`，并打开 `http://localhost:4173`。

## 导入书籍

1. 打开左侧面板里的“02 / 导入书籍”。
2. 填写书名，作者可选（不填会自动用文件名）。
3. 选择本地 TXT / MD / EPUB / PDF 文件，或直接粘贴正文。
4. 点击“导入并保存”。
5. 新书会立即出现在书架并成为当前书。

支持格式与限制：

| 格式 | 说明 |
| --- | --- |
| `.txt` | UTF-8 / UTF-16 / GBK 自动识别 |
| `.md` | 去除 Markdown 标记后导入 |
| `.epub` | 解析目录与章节，抽取正文文本 |
| `.pdf` | 文字型 PDF 可直接提取；扫描版（图片）无法提取，需先 OCR |

单个文件最大 64MB。导入内容会按句号、问号、叹号、分号和换行自动分句；雾化时会继续按照句子顺序逐字升起。

## API

### 获取书库和进度

```http
GET /api/library
```

### 导入新书（正文）

```http
POST /api/books
Content-Type: application/json

{
  "title": "书名",
  "author": "作者",
  "content": "书籍正文..."
}
```

### 导入新书（文件）

```http
POST /api/books/import
Content-Type: multipart/form-data

字段：title、author，以及文件字段 book（.txt / .md / .epub / .pdf）
```

### 保存某本书的进度

```http
PATCH /api/books/:id/progress
Content-Type: application/json

{
  "words": 32790,
  "pages": 320,
  "elapsed": 36,
  "selected": true
}
```

### 初始化种子书库

```http
POST /api/library/seed
```

## 项目结构

```text
.
├── index.html              # 单页前端
├── server.js               # 零依赖 Node 后端
├── Dockerfile              # 容器镜像（数据目录 /data）
├── .dockerignore           # 排除本地 data 等不入镜像
├── .gitignore              # 排除运行时数据、临时文件不入 git
├── data/library.json       # 自动生成的书单+进度索引
└── data/books/<id>.json    # 每本书的正文（自动生成）
```

## 控制

- 电源按钮 / 空格键：开始或暂停雾化。
- 雾量：影响喷字密度。
- 速度：影响喷字频率和单字留存。
- 声音图标：开启或关闭舒缓的合成背景音乐（暖和弦垫底 + 五声音阶钢琴式点缀，Web Audio 实时合成，无需加载音频文件）。
- 重新装满这本书：恢复当前书进度，并写入数据文件。
