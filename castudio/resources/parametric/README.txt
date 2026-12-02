CAStudio 参数化建模模块

CAD 内核：官方 CadFlow 0.2.0 Windows wheel（resources/cadflow-wheel，MIT，含编译的 cadflow_core.dll 原生后端与 OCCT 7.9.3 运行库；原生 cad.Model() 与录制图 r-op 均可用）。
运行/编辑器层：castudio_runtime（resources/castudio-runtime，Apache-2.0，改编自 PhySpace/SimpleCADAPI 2.2.6.post2，提交 9e749ed706aa3e40cbf78b2dcfff5717737a0c2f；完整许可证与归属见该目录 LICENSE / THIRD_PARTY.txt）。

使用流程
1. 打开原 CAStudio 项目，进入“参数”工作区。
2. 首次使用可从模板创建参数化程序：圆柱壳（parametric/cylinder.py）、平板（parametric/plate.py，长、宽、厚与可选孔阵列）或空白程序（parametric/blank.py，长、宽、高参数与一个方块 `body`，供 Agent 改写为任意几何；只经 API 安装，面板不显示卡片）。所选模板和入口文件记录在 parametric/program.json；没有该记录的旧项目按圆柱壳处理。已有项目不会覆盖原 CadFlow 源码或结果。
3. 打开编辑器。左侧编辑建模步骤与参数，中间选择实体、面、边、顶点，右侧检查 CAD 属性与标签。
4. 点击“发布”保存源码、STEP 和场景包，再用发布的 STEP 进行实体结构或热分析。

安装环境
- 使用 Python 3.12 的短路径 venv（例如 D:/castudio-env/cad）。
- 安装 requirements.txt 中的依赖，再 pip install --no-deps resources/cadflow-wheel/cadflow-0.2.0-cp312-cp312-win_amd64.whl resources/castudio-runtime（编辑器 webui 已预构建，无需 npm）。
- .studio/parametric-runtime.json 设置 {"python":"<venv>/Scripts/python.exe"}。
- CAStudio 根目录执行 npm run build，并正常启动 CAStudio。

运行方式
- CAD 编辑器是 CAStudio 管理的内嵌模块，每个项目有独立的本机服务和 notebook 工作区。
- cadflow 使用独立 Python 环境；原 CadFlow 和 CalculiX 运行环境保持独立。
- 参数化源码保存在项目 parametric/；每次发布保存在 parametric/exports/<运行编号>/。
- 发布时使用当前有效参数（包括尚未提交到源码的滑块覆盖值），并保存 effective-parameters.json。
- 重建发布快照时，应对 source/cylinder.py 使用 effective-parameters.json 中的覆盖值：
  from castudio_runtime.runtime.runner import run_notebook
  result = run_notebook('source/cylinder.py', overrides=json.load(open('effective-parameters.json')))
- Stage 1：每次运行新建一个共享 GraphSession 并按依赖顺序重放全部单元格，单元格缓存关闭（每次发布/重建完整重跑）；代码结构保留缓存接口供后续恢复。
- 本地模块、notebook 和 SDK 版本进入依赖摘要。不能将缓存命中当成新的求解结果。

Agent 接口
/api/projects/<id>/parametric/start
/api/projects/<id>/parametric/agent/snapshot
/api/projects/<id>/parametric/agent/cells
/api/projects/<id>/parametric/agent/cells/edit|insert|delete|run
/api/projects/<id>/parametric/agent/sdk
/api/projects/<id>/parametric/publish

源码改动
- resources/cadflow-wheel：官方 CadFlow 0.2.0 Windows wheel（原生 cadflow_core 后端 + OCCT 7.9.3，MIT；构建补丁与脚本见该目录）。
- resources/castudio-runtime：改编自 SimpleCADAPI 的运行时/编辑器层（runtime、editor 含预构建 webui、params/product/scene/build 等 shim）。
- resources/parametric：参数化 notebook、CAD 导出与本机服务适配器。
- ParametricPanel：CAStudio 入口及仿真交接。
