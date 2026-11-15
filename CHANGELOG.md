## 0.2.0 - 2026-11-12

- **开发会话首屏更轻**：会话状态浮层改为按需加载，减少首屏同步资源；状态展开、改动审阅与会话切换行为保持不变。
- **Windows 任务栏使用正确品牌图标**：开发运行与正式安装使用独立的应用身份，开发窗口不再回退为 Electron 默认图标；正式安装包继续沿用原有应用身份与快捷方式。

- **领航开发入口**：全新安装默认进入领航；已有默认、计划会话保留原模式，旧五阶段会话迁入领航，原阶段状态与专属执行链不再保留。删除最后会话后，新入口读取默认设置。领航按新任务加载内置方法和所需工作流，项目或第三方同名技能不能替换内置领航内容。
- **领航技能调用更可控**：领航中的通用技能不自动发现或调用；手动调用按用户许可的来源、文件位置和工作区核对，同名替换不继承许可。撤销许可只影响后续调用，保留已经进入历史的正文；默认、计划模式的技能行为不变。
- **真实产物与视觉反馈**：领航可展示本轮真实截图和日志，刷新后继续恢复；打开实时结果会重新核对页面身份。产物卡明确区分“产物存在”与“目标已验证”。输入区与模式标志提供浅色品牌光晕，普通模式关闭推荐或明确退出领航后不再反复出现。
- **内置协作指令统一语言**：默认、计划、领航的模式指令及领航工作方法统一为英文，面向用户仍按用户使用的语言回答。

- **界面细节打磨**：字号不再小于 12px，统一使用主题色变量，深浅色主题下颜色一致；尊重系统「减少动态效果」设置。
  - 停止请求没送达时显示提示，可一键重试，不再一直停在「正在停止」。
  - 设置里有未保存的修改时，关闭前先确认。
  - 切换会话后回到之前的阅读位置；窗口太窄时右侧面板自动收起。
  - Diff 文件头、子 Agent 详情、链接菜单、推理强度说明等可用键盘操作，读屏只播报真实运行阶段，视觉上仍保留轮播工作文案。
  - 计划文件读取失败时可重新读取；子 Agent 状态在活动行与状态面板中统一显示。
  - 表格单元格里的行内代码含竖线（如 `curl | sh`）时不再被拆成多列、溢出到表格外。
  - 侧栏与右侧面板静止时文字恢复清晰，不再发虚。
  - 后台运行列表按真实派遣关系排除子代理，普通会话的运行状态继续保留。

- **学习模式讲解更像有人带着学**：每轮只讲一步，先说清这一步要解决什么问题，再接着用户已经懂的地方往下推；用户答错或没听懂时先把这一处补上。求提示时逐次加码，不直接给出答案。
  - 回复下方另起一行列出 2–3 条追问建议，左对齐、无边框，跟着本轮内容和用户刚才的话变化，点一下就原样发出；模型没给建议时不再用固定文案顶替。复制按钮和时间不再与它们挤在同一行。
  - 精简可视化写法说明，去掉与教学提示重复的部分，学习会话的系统提示缩短约四分之一。

- **侧栏与过程行图标更清楚**：项目行改用文件夹图标，展开时换成打开的文件夹；过程行的文件按类型显示图形图标（文档、代码、标记样式、数据），不再用文字徽标挤在一起。
  - 列出项目根目录时显示为「项目根目录」，不再显示一个点。
- **技能、规则、子 Agent 设置重做为液态玻璃风格**：三个页面统一使用克制的玻璃质感，不再左右分栏。
  - 技能：两列小卡只显示名称和描述，导出、删除等操作收进三点菜单，点击卡片弹出详情；去掉“允许模型自动调用”开关，技能全量加载给模型，不设数量上限。
  - 第三方技能：默认只用 Nova 自己的目录；可按来源开启读取 `.agents` 与 `.claude` 下的技能（开启前需确认），原地读取、不再复制，关闭立即生效，目录里增删技能会自动刷新；符号链接指向的技能也能识别，重复的只算一份。
  - 规则：顶部用「全局 / 项目」切换，项目范围可选择具体项目；文件改为标签，编辑区占满整页，切换前有未保存提醒。
  - 子 Agent：列表改为卡片网格，点开进入详情页；工具按只读、修改文件、命令与进程等分组，并标出是否可修改工作区。

- **模型服务商设置重做为液态玻璃风格**：服务商改为单列列表，点「编辑」在原位展开，不再左右分栏；每个服务商单独保存，保存后设置页保持打开，后台任务模型选择后立即生效，删除自定义服务商需二次确认。
  - 「获取可用模型」改为弹窗勾选，新模型默认不勾选，已添加的模型锁定显示，只添加你勾选的；已保存密钥的服务商现在也能直接获取模型。
  - 模型行收成一行文字，需要时再展开设置显示名、上下文窗口、图片输入与推理强度；工具调用方式收进「高级」。

- **工作过程分两层折叠**：「已工作」内，两段说话之间的思考和工具调用收成一行中文摘要（如“读取 2 个文件，运行 1 条命令”），点开再看每一步；进行中的那一组保持展开，助手接着说话后自动收起。思考行改为中文，结束后只显示耗时。
  - 展开后的步骤放在固定高度的滚动框里，拖动底边可调高度、双击恢复；进行中自动跟随最新一步，上翻后不再拉回。
  - 过程行悬停只提亮文字，不再出现整行底色。
  - 大回合展开更顺：不再一次挂载上百行，常见机器上展开时的掉帧基本消失。

- **联网搜索开箱可用**：优先使用 Exa 与 Keenable 的匿名搜索接口，免费来源失败时继续尝试 Bing / DuckDuckGo，无需填写搜索密钥；Tavily 保留为可选增强。匿名服务有用量和网络限制。
- **网页读取更可靠**：发布列表等页面优先读取主内容，避免只返回版权页脚；中文价格和跨行文本可附来源，存在数量级歧义的数字保留为不确定值；旧请求不会覆盖强制刷新的页面缓存。
- **网页信息可按字段提取**：读网页时可直接提取价格、版本、日期、时长与列表等字段，并查看来源证据；页面未提供、结果不唯一或无法核对时会明确标记，不把猜测当成答案。默认整页阅读方式保持不变。
- **网页数值可在脚本中直接比较**：脚本编排模式可连续搜索并读取多个页面，价格等数值可直接排序、比较和筛选，中间网页不必全部进入主对话。
- **联网结果更轻、更易复用**：精简联网工具说明；相同页面与字段复用提取结果，强制刷新才会重新抓取和提取。已有页面缓存与长上下文归档行为保持兼容。
- **联网与脚本取消更可靠**：DuckDuckGo 请求串行并限制启动间隔，排队也计入总超时；共享脚本沙箱在排队和交权期间都可取消，后续任务不会被已取消任务卡住。
- **工具状态不再“先报完成”**：工具行只写“写入、执行”等动作，进行中、等待授权、失败与未完成由状态文案单独说明，等待授权时不会再出现“已写入”。
- **Agent 工作时历史消息不跳动**：后续任务运行期间，历史回答的操作栏保持原位，复制随时可用；重新生成、编辑重发和切换分支暂时禁用并说明原因。
- **桌面文字更易读**：可见文字统一不小于 12px，深色模式的辅助文字提高对比度；思考行、子代理、设置等处的元数据改用留白分隔，不再用中点拼接。
- **授权与提示更安静**：内联授权卡去掉被裁切的阴影，风险等级改用状态点与浅底，拒绝后果收成一行提示；提示卡与记忆文件选中态不再使用左侧彩条；输入区底部为阴影留足空间。
- **键盘与输入法更可靠**：工具行的“打开文件”可用 Tab 单独到达；阅读区宽度手柄支持方向键、Home、End 调整；开发、学习与答题输入框在中文选词确认时不会误发送；减弱动态时网页搜索加载图标停止旋转。

- **缓存命中统计持续保留**：会话用量随模型返回保存，切换对话、重载页面或重启后仍显示累计命中率；后台对话继续计入自己的会话，后续请求接着累计。旧版未保存的用量保持未知。

- **记忆文件可直接阅读和编辑**：长期记忆按主题保存，项目与全局范围可在设置中查看、编辑、置顶和遗忘；旧记忆保留类别迁移。
- **新会话带上核心记忆**：开启记忆后首轮加载一次，继续聊天和重新打开保持原快照；其余内容按需搜索和读取。
- **自动学习可选择开启**：默认关闭，开启后可从对话提炼长期信息；单个会话也可选择不记忆，重新开启不会补学关闭期间的内容。
- **遗忘会彻底清除**：除主题、候选、归档、索引和来源记录外，已保存会话里的记忆快照、整理与迁移备份也一并清除；清理失败时记忆保留并可重试。聊天记录不改动，并在确认时说明。
- **记忆隐私检查更完整**：工具和自动学习过滤更多密钥格式，手写敏感内容保存前需要确认。
- **新安装默认开启记忆**：全新安装（没有设置也没有历史会话）时记忆总开关默认开启，自动学习仍默认关闭；升级用户保持原来的记忆开关，**升级后保留你原来的记忆自动提炼设置**。
- **后台任务可用单独的模型**：模型设置新增「后台任务模型」，记忆提炼与主题整理可改用更便宜的模型，默认跟随当前模型；所选模型被删除或停用时自动回退。上下文压缩始终使用当前对话模型，以继续命中请求缓存。记忆设置页会显示自动学习实际使用的模型。
- **手动改记忆文件后检索即时生效**：在编辑器里直接改动记忆文件，下次检索会先同步改动；索引偶发出错时只在真正损坏时才降级为逐文件搜索。

- **长任务不再在 100 轮时被强停**：工具轮数默认不设上限（升级时清除旧版本保存的轮数上限，之后在设置里显式填写才生效）；改由循环检测把关——重复调用、连续失败或反复切换模式而没有进展时先自动换思路，再次打转才请你选择「换个思路继续 / 继续本轮不再提醒 / 停止」。
- **断流不再让整轮失败**：回复中途断线或服务端提前断开时，同一步自动重放（每一步最多两次），包括 XML 工具调用；已显示的半截内容被完整回复替换，未完成的工具调用不会执行。重试期间界面显示「重试中」而不是闪出失败。
- **思考型模型不再被首字超时误杀**：等待首个字节的时限按思考强度分档（低档 60 秒，最高档 270 秒），并按服务商特性适当放宽。
- **学习大纲偶发重复节点可自愈**：生成的大纲出现重复节点时自动修正重试，不再提示重启应用；本地存储暂时不可用时提示「再试一次」。
- **设置写入更安全**：保存设置改为原子写入，写到一半失败不会损坏已有设置；取消工具轮数上限时，其他设置仍完整校验，非法值不会写入。

- **主界面更有层次**：对话区改为玻璃面板，与侧栏、顶栏靠色阶和圆角分层，不再是平板一片；输入框常态有轻微的呼吸描边，聚焦后转为稳定高亮。
- **右侧面板像浏览器一样用标签**：审阅、文件、浏览器每个视图一个标签，「+」菜单随时再开，悬停出现关闭按钮，中键也能关；全部关闭回到启动器卡片。
- **右侧面板开合更顺滑**：展开与收起改为平滑过渡，收起时内容保留到动画结束才消失；拖拽分隔线悬停有跟随光标的光效，不再出现蓝色选中框。
- **拒绝 AI 改动更安全**：撤销文件改动前会先校验你正在看的版本——若在查看 diff 之后又编辑过该文件，拒绝会被拦下并提示，不会覆盖你的新改动；同一工作区还有任务在写文件时也会阻止撤销，批量撤销任一文件失败时整批不写盘；切换分支重放遇到快照缺口时不再跨过缺口套用后续改动。
- **拒绝失败有提示**：审阅面板与消息内的接受/拒绝按钮失败时就地显示原因，不再静默吞错。
- **设置页措辞更准确**：服务商凭据状态由「已连接/未连接」改为「已配置/未配置」，与真实含义一致。
- **模型选择更简洁**：输入区直接列出可切换模型；思考强度只展示当前模型真实支持的档位，默认档位直接落在具体选项上，MiniMax 这类没有可区分档位的模型不再出现无效强度菜单。
- **模型切换更跟手**：回复进行中也能切换当前会话的模型与思考强度，正在生成的回复不受影响，下一条消息起改用新选择；切换本身不再重读会话记录与全部会话列表，点选立即生效。
- **长会话归档更懂算账**：大段工具结果是否归档改为按服务商缓存价格算回本：低压力时只在少携带几轮就能抵回缓存重建成本时才归档，且优先选最靠后的断点，日常会话几乎不再打断缓存前缀；上下文逼近压缩线时改为「能省够就先无损归档」，尽量把有损的整段压缩往后推。
- **长会话压缩更省也更稳**：生成压缩摘要的请求与正常对话共用同一段缓存前缀，不再每次压缩都把整段历史按全价重算一遍；摘要偶发格式不合法时不再让整个任务失败，本轮先照常继续，稍后再试。
- **读完的长文件不再反复翻回**：大段工具结果不再看过一轮就换成占位符，只在结果滑出最近工作窗口、且一批能回收足够空间时才归档；刚读完的内容在后续编辑步骤里保持可见，模型请求缓存前缀也只被打断一次。archive_read 单页上限提高到 4 万字符，一次可读回中等大小文件。
- **打开长会话更快**：进入会话先展示最近对话，更早的记录按需往上补载；切换会话不再为刷新侧栏而重读全部对话。
- **启动更快**：打开应用时不再为已经结束的任务重读全部执行记录，清理工作放到窗口出现之后。
- **崩溃后未打开的会话也会留下中断回复**：关掉应用时还在跑的对话，下次启动不必先点开该会话，中断内容就已经写进记录。
- **工具流水更顺畅**：连续调用工具时界面不再被频繁落盘卡住。
- **工具进行中更稳**：工具跑起来时状态不再一条条打断界面。
- **大仓库里只读命令更顺畅**：查看目录、状态这类不改文件的命令不再先扫一遍全部文件内容，大仓库里不再因此卡住界面；真正改文件的命令仍可回退。
- **设置切换即时**：切换设置分区不再整页重载，回到刚看过的分区无需再等加载。
- **提问提交有进度**：提交答案时按钮显示「提交中…」，失败时就地说明原因，提问不会悄悄消失。
- **思考型模型不再空白停住**：模型只输出思考、没有正文也没有工具时，会自动再推进一次，而不是留下空白回复。
- **长对话等待回复更跟手**：上下文攒得很长时，每次请求模型前的准备计算不再重复序列化整段对话，等待「思考中」时界面更少出现整段卡顿。
- **多工具长任务更流畅**：一轮任务里调用大量工具时，流式输出期间界面不再整段重算过程时间线，长轮次越到后面越保持顺滑。
- **本会话允许的命令重启后仍有效**：对某条命令选过「本会话允许」后，关掉应用再打开同一个会话不必再批一次；删掉会话后这些允许一并消失，明确拒绝和高风险命令仍然优先。
- **模型操控内置浏览器更可靠**：各家模型都能正确看到浏览器工具的参数；多填的无关字段不再导致调用被拒，出错时直接告诉模型正确写法，不会原样重试到自动中断；在已有页面跳转不再新开页面，只开了一个页面时读取可省略页面编号；打开、后退、前进、刷新都等页面真正到位后才回报，后退不再失效。
- **本地预览不再误开 Nova 自己的界面**：开发模式下 Nova 界面服务改用不常见的固定端口，不再抢占项目常用的 5173；内置浏览器拒绝打开 Nova 界面占用的端口，并提示换端口，而不是显示崩溃的 Nova 界面。
- **失败与重试提示更克制**：轮次失败改为消息末尾的提示卡，说明与可点的下一步同处一卡，正文不再整片飘红；重试与压缩状态改为输入框上方的安静状态行，不再贴出服务商原始报错；重新打开会话后提示与按钮仍在。
- **报错提示只说原因**：设置、侧栏、学习面板等处的失败提示不再带「Error invoking remote method …」这类内部前缀，直接显示真正的原因。
- **用量记录损坏不再挡住会话**：会话的用量文件损坏或版本无法识别时，会话照常打开，用量显示为未知，原文件保留不被覆盖。
- **切换学习会话更稳**：切到已有记录的学习会话时先显示加载状态，不再短暂闪出空会话的起点建议；每个会话独立记住滚动跟随，打开即停在最新内容。
- **搜索时删除项目也会删全**：侧栏搜索过滤期间删除项目，仍按确认框所说删除该项目下的全部会话，不再只删搜索命中的几条。
- **可视化卡片更耐看**：网格里折叠的卡片按自身内容排布，不再被同排最高的卡片撑成大片空白；卡片内联最高放宽到 1200px，内容更长时底部提示可在卡片内滚动，也可一键展开；自带一套写死配色的可视化会在展示前被拦下并提示改用主题色，新生成的图表都能跟随深浅色切换。
- **可视化边写边长出来**：生成可视化时，卡片里实时显示已经写好的样式和页面结构，不再盯着进度条干等十几秒；内容写完即提示「正在发布…」，正式画面就绪后预览才淡出，中间不闪空白、高度不塌回占位；被打回的草稿不会留在对话里。预览只显示静态结构，页面里的脚本、联网和跳转一律不执行，生成中点到里面的链接也不会打开浏览器。
- **学习回答里可以直接放小组件**：学习模式讲解参数换算、方案对比、流程拆解这类轻量交互时，直接在回答里显示为滑块、选项、开关、输入框、指标、进度、表格、柱状/折线/饼图、流程与步骤、标签页、折叠区和记忆卡片，不用再等一整张可视化卡片；拖动滑块结果立即重算，回答结束、折叠展开、切换会话、刷新或重启后调过的值仍在，调完立刻刷新也不丢；条件里的「且 / 或」按常见写法短路，除零保护之类的判断能正常显示；按钮可以一次改多个值，「追问」把当前参数带进下一条提问。生成过程中控件暂时禁用，写错时退回显示为普通代码块。
- **组件上调过的值模型看得到**：在学习回答里的组件上调过参数再发消息，模型会知道你调成了什么，接着按新参数回答；这段说明只随下一条消息带一次，不显示在你的消息里，发送失败时保留到下次。
- **可视化只在学习模式提供**：开发对话回到专注写代码的纯文字助手，不再提供可视化卡片和交互组件，每次请求也不再携带这部分说明（约少 1200 token）；学习模式由模型按内容挑表达方式：直接解释用文字，要动手调参数、做对比、分步看机制或看分层架构时放小组件，复杂模拟和特殊图形才画完整的图，不再每轮硬配图。
- **可视化版式重做，小窗口也能看**：内联卡片里主画面占满整行宽度，详情栏紧凑排在下方，不再把表格和长段说明硬塞成左右两栏，展开到大视图时才左右并排；画布去掉多余的外层灰框，减少套娃边框；阶段标签平分整行、不再横向滚动，长流程按阶段分批展示；对比表首列固定不拆词、说明列自然折行，窄卡片里逐行变成带列名的小卡片；写死双栏比例的可视化会在展示前被拦下并提示改用自适应布局。
- **流程讲解改为边写边显示的分阶段组件**：讲数据流转、请求链路和生命周期时，回答里直接出现「阶段进度条 + 阶段说明与数据流 + 步骤列表 + 详情 + 跨阶段翻页」的讲解组件，详情里能看数据此刻的样子、展开对应源码，再一键「深入讲讲这一步」。组件随回答逐字生成，阶段和步骤写完一个就出现一个，不再长时间停在占位上、最后整张图一下子冒出来；完整可视化卡片只用于依赖盘点、方案对比和内置组件表达不了的自定义图形。
- **学习图更整齐，小窗口不再硬挤**：分层架构图统一模块宽度、列间距和整组中轴，空间不足时按行居中重排；点击模块可在下方查看职责、源码并继续追问。短流程只在空间足够时等宽横排，否则改成居中的纵向主链，长详情与翻页按钮也会自动分行，不再把六步和说明压成一团。

## 0.1.4 - 2026-09-06

- **长会话交接更可靠**：压缩后保留结构化交接信息，支持回读历史原文，改善上下文预算控制与中断后的恢复。
- **会话记录更完整**：保存完整工具结果与消息事实，改善重新打开会话后的连续性。
- **跨会话记忆更实用**：改进记忆检索与注入，减少对模型请求缓存前缀的干扰。
- **取消与失败处理更明确**：改善取消响应；远端结果未知时停止自动重试，避免重复请求。
- **回滚与阅读体验更稳定**：改善大文件、大仓库下的回滚保护，流式输出时保留用户滚动位置。
- **发布验证更完整**：发布前验证旧版检测、下载、安装与会话保留，发布后核验公开更新链路。

## 0.1.3 - 2026-09-02

- **feat(settings)**: 设置里可以手动检查应用更新
  - 通用设置的「应用更新」区块随时可发起检查，不必再等启动后的自动检查或重启应用
  - 就地展示当前版本与检查结果；发现新版本后可直接下载、查看进度并重启安装
- **feat(subagents)**: 子代理支持带着上下文继续跑
  - 对既有子代理可追加指令继续执行，已读文件与已形成结论全程保留，撞上轮数上限或跑偏后不必从头再来
  - 派遣结果暴露子代理会话标识，父代理可直接点名续跑
  - 同一子代理的每次执行在父会话各有独立活动行，状态互不覆盖；点开可见连续完整历史（含每轮追加指令）
  - 正在执行的子代理拒绝续跑并提示稍后重试；留有未答授权时先提示回答或忽略
  - 续跑沿用既有模型、权限与工具集，无法借续跑提权或换模型；父会话中途停止会级联取消进行中的续跑
- **feat(subagents)**: 子代理轮数按权限分档并接上壁钟超时
  - 子代理默认工具轮数收敛为单一来源：只读 40、可写 80，内置与技能派生的子代理统一跟随
  - 新建子代理表单不再预填轮数，留空即按权限档默认执行
  - 每个子代理派遣带 15 分钟兜底超时，超时后结果如实回传父代理且不占用并发额度
  - 子代理撞上轮数上限、重复失败熔断或空参保护时，回传文本不再包含面向人类的操作指引，改为告知截断事实与重新派遣建议
- **feat(subagents)**: 新增通用子代理并收紧可授予工具边界
  - 新增内置 general-purpose 子代理：支持有界混合读写、检索与命令验证，遵循父权限与 shared 隔离，不能再派遣子代理
  - 统一任务与目录发现提示，优先匹配专业角色再考虑通用角色
  - 预设保存边界新增编排与会话工具拦截，自定义配置不可绕过通用边界
- **feat(settings)**: 优化子 Agent 配置体验
  - 使用两步向导创建子 Agent，不再依赖原生输入框和 JSON
  - 增加独立详情页，支持结构化编辑、复制、启停和分层删除
  - 模型和工具只展示当前实际可用选项
  - 保存失败时保留草稿，并就近展示可操作错误；项目覆盖删除后自动恢复全局配置
- **feat(subagents)**: 子代理配置改用稳定身份与层级化保存
  - 每个子代理拥有创建后不可改的稳定 ID，显示名可随时重命名，改名不再影响项目覆盖、历史会话与显式派遣
  - 保存、启停、删除明确区分全局与项目层级；删除项目覆盖后自动恢复显示同名全局配置，不再连带误删
  - 内置代理在内核边界拒绝写入与删除，不只靠界面隐藏按钮
  - 配置损坏或版本不认识时如实报错并给出处置建议，不再静默显示为「没有配置」，也不会被新保存悄悄清空
  - 中文、特殊字符名称自动生成合法 ID，重名自动加后缀；旧格式配置自动迁移，首次显式保存后固化为新格式
- **perf(chat)**: 大文件工具参数流式预览更顺滑
  - 同一批次内同一工具调用只解析和写入一次，写大文件时 300ms 刷新点不再因重复解析卡住主线程
  - 流式文件卡片、工具轨迹与最终结果保持不变，取消与错误收尾不受影响
- **perf(chat)**: 工具流水期间消息区与等待徽标更稳定
  - 计划审批的投影与订阅收窄为稳定小视图：等价快照不再触发无关消息的重渲染，审批卡只下传给所属会话与消息
  - 消息行的展开回调按消息稳定化，子树的 memo 在消息重渲染时仍保持命中
  - 等待徽标只在等待数量变化时查询主进程，相同结果不产生额外渲染，倒序到达的旧响应不覆盖新结果
- **feat(subagents)**: 子代理支持明确模型路由与有限只读并行
  - 自定义子代理可跟随默认模型或固定到可用模型，并只展示模型明确支持的思考强度
  - 单次派遣可覆盖模型与思考强度；歧义、不可用或能力未知时在创建子会话前明确失败
  - 两到四个独立只读任务可并行执行，容量不足时有界排队，部分失败仍保留其他结果
  - 停止父任务会取消未完成项，单独停止子任务不影响其他项；项目级配置与同 ID 覆盖按当前工作区生效
- **perf(inspector)**: 调整右侧面板宽度时聊天内容不再卡顿
  - 拖动分隔条时，消息阅读区与输入框保持拖动开始时的宽度，收窄的空间自然裁剪，不再逐帧重新排版文字与重测行高
  - 面板内部的审阅 diff 与文件内容在拖动中同样保持稳定，不再随指针反复回流
  - 指针高频移动合并为每个动画帧处理一次，松手时最终宽度精确落定并只保存一次
  - 流式输出期间的自动跟底与手动上滚阅读不受影响

## 0.1.2 - 2026-08-30

- **feat(update)**: 新版本到达时由用户决定何时下载与安装
  - 启动后自动检查公开 GitHub Release，发现更新时在设置旁显示提示，不再后台静默下载
  - 更新弹窗展示版本、发布日期和完整更新日志，并提供下载进度、失败重试与重启安装入口
  - 发布流程自动生成 Windows 安装包、差分文件和更新元数据，版本标签与应用版本不一致时停止发布

## 2026-08-26

- **feat(permissions)**: 权限模式改为跟随会话，并在输入区直接可见
  - 提供「请求批准 / 自动 / 完全访问」三档权限；完全访问启用前会明确确认，运行中与等待授权时不能切换
  - 自动模式放行常规开发操作，高风险命令、网络写入和工作区外访问仍会请求确认；Plan 始终保持只读，显式拒绝规则不会被完全访问绕过
  - 文件、Shell、进程控制与网络按真实副作用分别授权；工作区外路径统一按规范路径校验，符号链接与目录联接不能绕过工作区边界
  - 子代理继承父会话权限，独立的只读上限不再伪装成 Plan 模式；无界面运行必须显式选择权限模式，不再因漏装权限模块而静默放行

## 2026-08-25

- **feat(agent)**: 长命令与交互式程序不再被限时终止，可转入会话持续观察与交互
  - 终端命令运行超过两分钟不再被强制杀掉：自动转入后台会话并返回引用，可继续读输出、写入输入或终止，构建、安装、数据迁移这类长任务不再中途夭折
  - 交互式程序从基本不可用变为可用：Python / Node 等 REPL、登录提示、需要回车确认的向导，都能在进入会话后继续对话式操作
  - 新增「终端会话」工具：读取新输出（输出静默即返回，不空等）、写入输入、中断与终止；观察与终止类动作全模式可用，写入在只读阶段被拦下，会启动交互入口的命令始终逐次确认且不能被白名单放行
  - 会话输出自动剥离控制字符、折叠进度条刷屏；大量输出滚动保留末尾，完整内容落盘可查，临时文件随会话收尾与下次启动清理
  - 每个聊天会话最多 8 个活跃进程、未读输出总量有上限，超限明确提示而不是悄悄丢弃；删除会话、中止任务、子任务结束、退出应用都会收掉所属进程
  - 新增「持久终端会话」设置项（默认开启），关闭后退回原先的限时终止行为

## 2026-08-24

- **feat(chat)**: 工作过程完成后整体折叠，只留最终答复
  - 以最终答复为界：工作中全程展开，可直接看到思考、工具与计划审批；答复输出后整个过程（含思考、工具、问答与计划卡）丝滑折叠，展开「已工作」可回看
  - 完成后显示「已工作 X 分 X 秒」（中止为「已停止 · 工作了 …」），重开会话仍保留时长；进行中计时只在底部追踪器，消息里不再出现「工作中」折叠头
  - 连续探索、写入和命令收成中文摘要，展开后是平铺时间线，不是目录树
  - 计划审批卡归入工作过程，等待批准时保持可见可交互；批准与修改后不再外露残留
  - 忽略计划的决定随审批卡留档：完成后原位翻为灰态「已忽略」，重启回看仍然成立
  - 没有生成总结的轮次显示「已结束，未生成总结」，不再拿过程内容充当结论
- **feat(chat)**: 计划审阅保持在同一个任务中连续完成
  - 计划生成后直接进入任务内审批；批准后沿用当前运行继续实施，修改意见原样回灌并原位更新计划，忽略则正常结束并保留当前计划
  - 计划卡改为紧凑预览，支持复制与右侧完整阅读；关闭完整计划后恢复此前的审阅或文件面板状态
  - 普通 Plan 与 XForge 共用批准、修改和忽略交互，旧的卡片代发消息与单独批准入口已移除

## 2026-08-22

- **fix(code-index)**: 开发启动可靠识别索引数据库的原生运行环境
  - Node 测试留下不同 ABI 的数据库绑定时，启动前直接指出版本差异和恢复命令，不再进入应用后反复报索引打开失败
  - 主进程装配入口不再被功能模块反向加载，IPC 与窗口生命周期只初始化一次
  - 真实 Electron 冷启动、索引构建、查询、重载恢复与工作区切换链路通过
- **fix(chat)**: 计划审阅卡操作加固：失败可回滚重试，历史卡片降级只读
  - 点「执行」后实施指令未能发出时（如 Agent 正忙），自动切回计划模式并保留重试入口，不再卡在默认模式且卡片无按钮可用；回滚失败时明确提示需手动切回
  - 卡片的执行/更正/批准操作前校验所属会话：页面切到其他会话后点击旧卡片会被拒绝并提示，批准与更正指令不再可能发进错误会话
  - 同一计划多轮修订后只有最新卡片提供「执行 / 需要更正」，历史卡片保留内容阅读并提示以最新卡片为准，不再多张可批准卡片并存
  - 测试：失败回滚、会话归属守卫、历史卡只读与最新卡选择等定向用例；typecheck 通过
- **fix(agent)**: 中断的轮次不再残留「永远执行中」的工具记录
  - 轮次被中断或出错结束时，仍在执行中的工具调用在落盘前统一收敛为中断终态；重启后计划卡片显示中断结果，不再永远转圈且无按钮
  - 消息落盘与轮次草稿转正共用同一收口，两条恢复路径都不会把残留带进会话
  - 测试：中断与出错两条终态路径的落盘断言
- **fix(agent)**: 计划批准相关工具措辞与审阅卡契约对齐
  - 模式切换工具不再暗示「计划完成即可切回默认」，改为用户明确批准计划后才使用，与审阅卡承担批准决策的契约一致
  - 提问工具的审批禁令补充豁免：用户要求就更正内容提问时（如「请询问我希望调整哪些部分」）正常提问，避免模型连要改什么都不敢问
  - 工具面基线随文案刷新
- **fix(agent)**: 修复中断与恢复链路的四处卡死
  - 「继续分析」不再把中断的轮次转成无人执行的状态：改为代发一条继续指令开新轮次，发送失败时保留横幅可重试，会话不再永久锁定
  - 切到恰好正在收尾的会话时，以水合完成时刻的最新运行状态为准，不再出现永远转圈、发不出消息的假运行
  - 退出或崩溃时挂起的权限请求在重启对账时统一收敛为已取消，侧边栏不再残留永远清不掉的「等待你处理」
  - 子代理的权限请求现在出现在父会话的子代理活动行上（带「子代理请求权限」标识），可直接允许或拒绝，不再静默卡死子任务
  - 测试：对账收敛、继续语义、水合终态复核、子代理权限路由与锚定等定向用例；typecheck 通过
- **fix(chat)**: 修复八处跨会话与流程错位：状态不再串门，失败不再静默
  - 停止与中断状态按会话归属：在其他会话不再看到或触发属于另一个会话的「正在停止 / 强制终止 / 异常中断」，不再误停错杀
  - 删除正在运行的会话会弹出明确提示，不再点了没反应
  - 轮次出错结束时自动派发已排队的消息；派发失败的消息回到队列原位，不再静默丢失
  - compose 手动「完成计划阶段」自动留下批准记录，计划卡与门禁状态一致，不再出现按钮凭空消失、事后又被门禁拦住
  - compose 批准成功但引导指令未发出时，指令自动放入输入框待确认发送，不再断在半截
  - 重新生成 / 编辑重发的准备窗口内禁用其他消息操作与发送，不再出现分叉竞态导致的消息乱序
  - 分支元数据刷新失败时保留标记并在下轮自动重试，分支翻页器不再永久停在旧值
  - 测试：跨会话归属、删除反馈、队列回队、门禁留痕、分叉守卫、元数据重试等定向用例；typecheck 通过
- **fix(chat)**: 修复八处收尾与边界缺口：草稿不丢、取消不误伤、上限有提示
  - 发送被守卫拦截时（如分叉准备窗口、缺工作区）输入草稿与附件原样保留，不再凭空清空
  - 轮次出错或被取消时同步清理「发送中 / 运行中」绑定，后续发送不再被残留状态挡住
  - 停止任务只清归属本次取消的权限请求，子代理正在等待批准的请求不再被误清
  - 「记住后允许」写入规则失败时中止放行并明确提示，不再留下以为已授权的假象
  - 未重放改动卡的安全禁用与可关闭的横幅解耦：关闭横幅不再解除禁用，评审区与消息流的灰显判定统一为同一来源
  - 切会话时清掉上一会话的分支元刷新标记与灰显，不再串到新会话
  - compose 修复-复审达到上限时回退入口预先禁用并提示「已达审阅修改上限」，不再点了才报错；循环计数随会话水合恢复
  - 会话水合对异常响应增加守卫，不再静默卡在水合中途
  - 测试：草稿保留、取消归属、规则失败中止、灰显同源、上限预禁用等定向用例；修复一处被旁路拉取抢占的既有测试 mock；typecheck 通过
- **fix(chat)**: 中断恢复与强制终止横幅的按钮恢复鼠标可点
  - 「继续分析 / 回滚本轮 / 查看已执行步骤 / 关闭 / 强制终止」此前被 composer 容器的事件穿透设置波及，鼠标点击落空、只能键盘操作；现已恢复正常点击
  - 测试：中断恢复 E2E 改回真实鼠标点击锁定该链路

## 2026-08-21

- **fix(chat)**: 计划审阅交互理顺：审阅卡回到消息流原位，批准决策收归卡片
  - 计划卡片不再钉在整条消息最底部，而是按真实调用顺序插入：过程树之后、收尾说明之前；保存计划后的模式切换行等按发生顺序排在卡片后面
  - 计划保存期间卡片在原位显示「正在生成计划」旋转态，写计划的过程可见
  - 待审阅时卡片右下角改为列表按钮：默认「执行」，下拉可选「需要更正」；点执行自动切回默认模式（输入框旁的 Plan 标识随之消失）并接着实施；点需要更正则停留在计划模式，模型正常追问要改什么后停下等回复，不再用提问面板代替审批
  - 保存计划后模型不再自行切换模式、不再用提问追问"是否开始实施"：计划指令与工具输出明确收尾等待审阅卡选择，提问工具说明新增审批反例护栏
  - 测试：审阅卡执行/更正行为、save_plan 消息流边界顺序、plan 模式指令契约等定向用例更新并通过；typecheck 通过

- **feat(code-index)**: 为 Agent 增加可选的本地代码索引，先定位再阅读
  - 默认关闭；打开后模型多一个「代码索引」工具，用来找符号、依赖和修改前应检查的位置，再按建议去 `read` 源码
  - 索引在后台建立，不挡住聊天；空闲后自动释放解析进程，平时只保留本地查询
  - 设置里可开关、重建和打开索引目录；正常就绪时界面不出声，只在首次构建或异常时提示
  - 无界面评测可开对照臂比较探索次数、工具结果体积和压缩次数；任务或指标对不上时不会当成有效对照
  - 安装后可以建索引、查代码结构；关闭时聊天和原有工具不变
  - 语法资源单独放在安装目录，安装包不重复携带、也不带上无界面评测产物

## 2026-08-11

- **perf(agent)**: 编码 harness 可靠性升级：长会话缓存更稳、失败能换路、编辑落盘可核对
  - 大型工具结果归档占位符在同一任务内与多轮对话间保持稳定（按内容寻址），模型提示词缓存不再因随机标识漂移而失效，长会话后续请求更多命中缓存、更省 token
  - 同一调用连续失败达到阈值时，先引导模型换路（修前置条件、换参数或换工具），仍重复同一失败调用才中断；无关工具的成功不再错误清零失败计数
  - 编辑文件写入后重读真实字节逐字节核对，不一致时恢复原文并返回可诊断错误，杜绝静默错写
  - 模型网关返回带未转义控制字符的工具参数时受控修复后继续执行，不再整轮中断；修复次数进入事件与汇总，可观测
  - Bash 等工具子进程不再继承模型服务凭据，缩小密钥暴露面
  - 无界面任务：执行指令聚焦定位、实施、验证；仅产出思考而未给出正文或动作时不再被误判为任务完成
  - 测试：runtime/agent、artifacts、editTool、headless 等 59 个文件 676 条用例通过；typecheck 通过
- **fix(eval)**: DeepSWE 评测链路修复（仅评测基础设施，不影响产品行为）
  - 迁移到官方 Pier 0.3 任务生命周期，恢复官方补丁判分链路；评测网络严格隔离，仅对模型调用开放冻结入口，结果绑定真实模型端点
  - 修复 Pier 代理启动脚本在 Windows 下被写成 CRLF 导致代理容器启动即崩的问题（对固定版本打幂等 LF 补丁，冻结配置记录摘要并在执行前校验）
  - 零费用补丁 canary 改为与正式评测相同的代理路径，代理健康、补丁提取、官方判分全链路验证通过
  - 测试：Python harness 33 条用例通过
- **fix(headless)**: 无界面批处理任务结束后进程可靠退出
  - 任务里用 nohup 等方式拉起的后台进程会继承工具子进程的管道句柄，导致任务实际已完成、摘要已输出，进程却被残留句柄拖住不退出，批处理/评测等外部调用方只能干等到超时；现在摘要写完并真正刷入管道后立即退出，管道对端异常时 5 秒兜底强制退出
  - 代理出网链路支持 NOVA_PROXY_DEBUG=1 诊断开关，可按阶段（CONNECT 建连、TLS 握手、请求发出）排查企业代理或隔离网络问题，输出不含凭据
  - 测试：退出保证定向用例 3 条；typecheck、全量单测通过
- **feat(ui)**: 会话导航体验对齐主流 Agent 桌面端：双栏通顶布局 + 置顶分区 + 会话路径面包屑
  - 拆掉贯穿窗口的顶栏：侧边栏与内容区各自通顶、中间分界线分开；侧栏顶行放品牌与折叠开关，内容区顶行放路径面包屑与右侧操作组，两行各自承担本栏的窗口拖拽
  - 侧边栏新增置顶分区：会话菜单可把常用会话钉到顶部独立分区（带图钉标识），置顶状态随会话落盘，重开应用不丢；置顶只改展示分区，不打乱各项目的最近活跃排序
  - 内容区顶行靠分界线一侧新增「工作区 / 当前会话」无边框路径面包屑，点击展开当前工作区下的会话列表快速切换；焦点在子代理会话时显示其父会话，与侧边栏高亮规则一致
  - 内容区顶行右侧新增当前会话「⋯」菜单：置顶/取消置顶、删除当前会话，不用回侧边栏找行；窗口控制按钮保持右上角原位
  - 工程：置顶字段为可选持久化字段，旧会话缺省视为未置顶，无需迁移；置顶写入刻意不刷新会话活跃时间；侧边栏会话行渲染收敛为单一实现，置顶分区与项目分组共用
  - 测试：置顶持久化读写往返、摘要透传、不刷新活跃时间、服务广播链路、置顶投影纯函数等定向用例；typecheck / 架构门禁通过，全量测试除本机既有环境失败外全绿

## 2026-08-07

- **feat(compose)**: compose 模式重建为主 Agent 亲自带队的六阶段生命周期：阶段指南注入 + 按阶段工具门禁 + 顶部阶段条
  - 模式指令改写：主 Agent 按「构思 → 计划 → 开发 → 验证 → 审查 → 收尾」亲自推进，不再路由到编排工作流；每轮对话尾部注入当前阶段指南（六份 markdown，只写目标、完成标准与交接约定），切阶段只改尾部，历史消息与缓存前缀不动；废弃的编排入口在 compose 下物理拦截，防止误入旧流水线
  - 按阶段工具门禁：构思只读、计划仅可写计划文档，开发起放开完整工具集；越界调用返回中文可读原因并说明解锁方式；自动推进（auto）轮次确认门自动通过、不等用户回复，工具门禁仍按阶段生效
  - 聊天顶部新增常驻阶段条：六节点横排细线串联，当前阶段呼吸高亮、完成打勾、跳过带原因标记、待办置灰；点击已完成节点展开详情（计划节点可查看并打开计划文档）；「⋯」菜单提供手动完成/跳过/回退兜底（原因必填、运行中锁定），与生命周期工具共用同一套转换校验与唯一事件源；阶段转换调用不再以工具行刷屏
  - 会话恢复：会话详情透出阶段表，切会话即水合阶段条；旧会话无阶段表时按初始表纯显示，不回填落盘
  - 工程：阶段游标推导（当前阶段/终态/可回退范围）收敛为 shared 单一实现，门禁与 UI 投影共用；import 边界扫描器学会剥离 Vite `?raw` 查询后缀（指南以 `.md?raw` 注入）；新增 IPC 入口校验会话模式与类型，非 compose 主会话无法写入阶段表
  - 测试：门禁放行/拒绝矩阵、指南随阶段切换与 auto 行为、IPC 边界与事件推送、投影纯函数、阶段条交互等定向用例；typecheck / 架构门禁 / 全量测试通过（skillZip、SubagentSessionHeader 等 5 例为本机环境与分支既有失败，与本次改动无关）

- **feat(compose)**: 审查阶段改为唯一只读子代理独立审查；所有子代理在消息流统一为紧凑活动行，改动文件后附 diff 卡
  - 审查合同：主 Agent 用自然语言 brief（需求背景、计划位置、改动清单、验证证据）向内置 review 子代理交接，如同向同事交底；子代理只读独立审查正确性、范围、架构边界与安全，交回 markdown 报告；通过与否由主 Agent 阅读后亲自判断，不再解析结构化输出
  - 修复-复审循环上限兜底：审查阶段发出的回退计入会话级循环计数（随会话持久化，重开不丢），第 4 次回退被拒绝并提示主 Agent 向用户说明、停在审查阶段；回退计划等绕行路径同样计数，无法绕开上限无限重审
  - 子代理紧凑三段式：消息流中的子代理统一为一条紧凑活动行——状态点脉冲 + 名称 +（模型 · 思考强度）+ 状态与耗时；次行运行中显示当前动作（左→右呼吸微光，与阶段条同一动效语言），完成后翻转为结果一句话；点击在原处弹出悬浮面板查看工具调用记录、思考摘要与最终报告，运行中实时刷新，不再跳离当前会话
  - 子代理改动文件后行下方出现 diff 卡：N 个文件、逐文件 +/- 行数、超出折叠；Review 展开内联差异审查，逐文件接受/拒绝经路由表接回既有消息级检查点恢复；只读子代理无 diff 卡
  - 工程：子代理运行时继承父会话思考强度覆盖，投影显示与运行实际一致；新增会话级差异聚合（跨消息取每文件最早备份对比当前工作区）与对应 IPC；差异增删行数统计收敛为 shared 单一实现
  - 测试：循环上限与绕行拒绝、计数持久化恢复、会话级聚合（多消息合并/先建后删/审查痕迹合并/路由表）、三段式渲染与面板开关、diff 卡出现条件与审查路由等定向用例；typecheck / 架构门禁 / build 通过，全量测试除本机环境与分支既有失败外全绿

## 2026-08-02

- **fix(main)**: 根治多实例争用 userData 缓存导致的启动白屏
  - 根因：无单实例锁，僵尸 Electron 实例长期持有 userData 的 Chromium 磁盘缓存目录；新实例的缓存后端既读不了已损坏的旧缓存（block_files / backend_impl Critical error），也因目录被占用无法自恢复（Unable to move the cache: 拒绝访问）。dev 模式页面经 HTTP 缓存加载，缓存后端损坏即渲染白屏；生产模式走 file:// 不经过 HTTP 缓存，所以打包版不发病
  - 修复一（防复发）：`requestSingleInstanceLock` 单实例锁，第二个实例直接让位并聚焦已有窗口，不再并行争用缓存目录；主进程装配收敛到 `bootstrap()`，仅持锁实例执行
  - 修复二（自愈）：新增 `src/main/cacheReset.ts`，持锁后在 Chromium 初始化缓存前物理删除 Cache / Code Cache / GPUCache / Dawn*Cache 目录，每次启动必然拿到全新缓存；单个目录删除失败只记日志不阻断启动
  - 验证：复现链路取证（CDP DOM 挂载检查 + 进程/端口/ACL 排查）；修复后生产与 dev 两种模式启动终端零缓存错误、DOM 正常挂载；第二实例按锁退出；typecheck / build / 全量测试通过（+3 用例）

- **feat(ui)**: 聊天与侧边栏界面对齐主流 agent desktop（Codex）的扁平信息层级
  - 工作过程区（TurnProcessTree）：三层嵌套（Worked for → Processed tools 摘要条 → 灰色轨迹列表）扁平化为单层「已工作 X 分 X 秒」折叠头 + 过程时间线；过程内中间状态句改用与最终结论一致的正文颜色字号；文案中文化（正在工作… / 已工作 · 已停止）；live 默认展开、completed 默认折叠的行为不变
  - 数据模型精简：`buildTurnRenderModel` 删除随 L2 摘要条失去消费者的 `summary`（文件计数、diff 统计、思考摘要）与 `diffCache` 入参；diff 增删统计的唯一来源收敛到 DiffViewer 的 `countEntryChanges`
  - assistant 消息去卡片化：移除背景/边框/阴影，正文平铺在页面底色上；错误态保留浅色反馈面；用户消息气泡不变
  - 文件变更审查改为合并卡片：头部「已编辑 N 个文件 +X -Y」+ 批量「撤销 / 接受」按钮，文件列表默认只展示 3 行并以「再显示 N 个文件」展开，每个文件行附带自身增删统计；单文件 diff 不再对 pending 文件自动展开（点击文件行展开）；「只看未审阅 / 按目录折叠」保留为过滤开关
  - 侧边栏会话项压缩为单行：右侧显示相对时间（刚刚 / N 分钟 / N 小时 / N 天），hover 或键盘聚焦时切换为重命名/删除按钮；完整时间与消息数移至标题 tooltip；子代理状态徽标改为图标 + sr-only 文本（可访问性与既有测试不变）；项目分组头常显「N 个任务」计数
  - 测试：TurnProcessTree mount 门控改写为单层语义，turnSummaryDisplay 中文化断言，turnProcessModel 删除 summary 用例，DiffViewer +3 用例（合并卡片统计、折叠展开、头部批量操作）；typecheck / build / 全量测试 2781 通过

## 2026-08-01

- **fix(workflow)**: 修复 compose 编排真实运行中 brainstorm 反复失败且阶段"静得像卡死"的问题
  - 根因一（不可观测）：子 agent 在私有 EventBus 上运行，除权限请求外不向父总线转发任何活动；`workflow_log` 虽存在但 main 不转发 renderer，且失败被 `catch→null` 吞掉，run 目录只剩 run.json，无法诊断
  - 根因二（解析脆弱）：`extractJson` 只取第一个围栏与"首个 { 到末个 }"切片，真实模型输出（散文+多围栏+示例对象）极易解析失败；且 AgentLoop 单 messageId 覆盖全部工具轮次，中间轮次的噪声文本会污染解析
  - 修复（host/agentFn）：失败原因细分为 aborted / timeout / loop-error / empty-output / schema-parse-failed，统一经 run 日志落盘并随 `workflow_log` 上行；schema 解析改为"最终轮文本优先 + 多候选 + required 字段过滤"；解析失败自动做一次无工具修复重试（成功结果照常进 journal），一次性格式失误不再杀死整个 workflow
  - 修复（`extractJsonCandidates`）：产出全部可解析候选（整段 → 各围栏 → 各平衡大括号切片，跳过字符串/转义），`extractJson` 保持原签名取首候选
  - 修复（startStage 语义）：compose 的 startStage 现在是真正的进入点——`startStage=plan` 不再被静默拖回 brainstorm；失败 reason 给出可执行的恢复建议（重试或以 plan 起跑）
  - UX（renderer）：进度块新增活动区，子代理工具调用以单行活动行实时附着到当前阶段进度块（相邻重复行去重）；失败时活动区展示最后一条诊断。新增 `workflow:log` IPC 通道与 `handleWorkflowLog` store handler
  - 测试：+20 定向用例（多候选提取、修复重试成功/失败、required 过滤、最终轮优先、活动上行与去重、plan 跳过 brainstorm、log 转发与进度块附着）；typecheck / build / 全量测试 2726 通过

- **fix(workflow)**: compose 实现阶段支持非 git 仓库自动降级到主工作区顺序执行
  - 根因：当同一批次有多个任务时，`implement` 默认使用 `git worktree` 隔离；目标项目没有 `.git` 或 git 仓库没有提交时 `Worktree.create` 直接抛错，所有实现任务失败，run 目录也没有 log
  - 修复：`HostFns` 新增 `supportsWorktree()` 能力查询；`implement` 根据该能力决定多任务批次使用 worktree 并行隔离（git 仓库），还是降级到主工作区顺序执行（非 git 仓库），避免无 git 用户无法使用
  - `prepareWorktreeTask` 创建失败时写入 run 日志，提升无 git 以外的 worktree 失败诊断能力
  - 测试：新增 compose 非 git 工作区同批顺序执行用例、worktree 非 git 目录检测用例；typecheck / build / 全量测试 2728 通过

## 2026-07-31

- **feat(workflow)**: 新增 deep-research 与 code-review 两条编排工作流（Workflow 模式 P5）
  - `deep-research`：brief（提炼研究问题）→ research（并行只读检索）→ synthesize（综合结论）→ review（证据复核）。research 阶段一次性并发发起全部子问题，并发窗口由 host 的两层信号量控制；单个子问题失败只落成一条 failed finding，不影响其余子问题。检索原文留在子 agent 上下文内，主编排只承担结构化摘要的开销
  - `code-review`：单阶段。优先收集工作区未提交改动，工作区干净时回退到最近一次提交，再以只读隔离做代码审查，产出带文件行号的问题清单。非 git 仓库或无可审查改动时立即失败，不空跑 agent
  - 结论一致性：调研结论无任何来源引用时强制 block；代码审查存在 critical 问题时强制 block、存在 high 时 pass 降级为 conditional，避免模型给出与问题清单自相矛盾的结论
  - 路由：`WorkflowDefinitionMetadata` 增加 `matchHints` 并在 compose 模式 system prompt 中渲染。此前该字段无消费者，模型只能靠 description 区分"改代码 / 查资料 / 审代码"三类语义相近的请求
  - 新增 `definitions/agentOutput.ts` 承载 agent 输出归一化原语（asRecord / asString / asStringList / asEnum / truncate）
  - 测试：+21 定向用例（并发峰值、失败隔离、只读工具集与不可提问、取消路径、范围回退、verdict 降级）+ 路由元数据断言；typecheck / build / 全量测试 2994 通过

# Changelog

## 2026-06-30

- **feat(session)**: 会话树模型阶段 1–3 + Tier 2 forward 快照
  - 数据：v4 `parentId` / `currentLeafId`、`tree.ts` 纯函数、`migrateV3ToV4`；`SessionStore.appendMessage` 自动挂 parent；上下文与分页走 active path
  - 分叉：`workspace:edit-resend`、`workspace:regenerate`、`workspace:switch-branch`；用户消息编辑、assistant 重新生成、翻页器 `‹ k/n ›`；`BranchMeta` 由主进程折叠下发
  - 刷新：`WorkspaceState.messagesRevision` 双轨策略（switch 立即 bump；edit/regenerate 流式结束后 `finishBranchMetaRefresh`）；`workspace:bump-messages-revision`
  - 文件：Tier 2 `forward/` 快照 + `revertWorkspaceForMessageIds`（非破坏性）+ `applyForwardForMessageIds`；切分支全额重放成功无 Tier 1 横幅；缺 forward 降级灰显 diff
  - 清理：删除 `rollback-message` / `workspace:rollback-message` 死代码
  - 测试：+6 用例（`forward.test.ts`、`WorkspaceService.branch.test.ts` 等）；全量 1585 通过
  - 详见 `docs/未来目标/会话树模型设计.md`；阶段 4（delete-branch / repair-forward / compaction 树）见 §18

- **fix(runtime)**: bash 命令退出码非零不再误判为工具故障，且失败时保留完整输出
  - 根因：`bash/index.ts` 的 `composeResult` 把退出码非 0 一律判为 `success:false`，而上层 `toolBatchExecutor` 在失败分支会**丢弃 output、只把 `命令退出码: N` 喂给模型**。导致 grep/findstr 无匹配、where 未找到、mvn 编译报错等情况下，模型看不到任何 stdout/stderr，只能盲目换命令反复重试
  - 改动 #1（`bash/index.ts`）：命令正常跑完、仅退出码非零时改为 `success:true`，并在 output 顶部加 `[命令退出码: N（命令已执行完成；非 0 不一定是错误，请阅读下方输出判断）]` 标注；超时 / 取消 / 信号终止 / spawn 失败仍为 `success:false`
  - 改动 #2（`toolBatchExecutor.ts`）：失败分支不再只回传 error 文案，将工具已产出的 output（如超时前的部分日志）附加在 error 之后，确保模型在真失败时也能拿到可用信息
  - 连带收益：业务性非零退出不再计入 `stopPolicyExtension` 的重复失败熔断，也不再被 UI 标红；真正的工具故障行为不变
  - 测试：更新 `bashTool.test.ts` 两条退出码用例，typecheck + bashTool/toolBatchExecutor/AgentLoop 共 68 用例通过

## 2026-06-29

- **feat(renderer)**: 会话消息显示分页（P1-c）
  - 进入会话仅渲染最近 20 条尾部消息；用户上滚到顶时按游标每次补载 40 条更早历史并 prepend，修正 scrollTop 避免视口跳动
  - 主进程 `LOAD_SESSION` 仍全量读盘用于上下文容量拆分，但返回 renderer 的 `SessionDetail.messages` 改为尾部子集 + `hasMoreMessagesAbove`
  - 新增 `load-session-messages` IPC 与 `SessionStore.loadMessagesPage`；用户上滚补载后暂停 `trimMessageWindow` 头部裁剪，恢复对超长会话早期历史的可访问性
  - 测试：SessionStore 分页、sliceMessagesPage、useChatStore loadOlderMessages；typecheck + build

- **fix(renderer)**: 修复 bash 权限确认期间工具卡片渲染卡顿
  - 根因：bash / 验证命令权限确认也会让 Agent 等用户决策，期间 `message_end` 不会触发、`isGenerating` 仍为 true；此前只有 askQuestion 会传入 `isPausedForInput` 暂停流式动画，权限等待态仍会让 `ThinkingBlock` / `useStreamingRenderPool` 按生成中状态运行
  - 修复：`ChatPanel` 将 `pendingAskQuestion`、`pendingPermissionRequest`、`pendingVerificationRequest` 统一折叠为“等待用户输入”暂停态，并只传给等待用户决策的目标消息；同时 `useStreamingRenderPool` 在待渲染字符池清空后停止 rAF，后续文本增长时再重新启动，避免空池每帧空转
  - 测试：补充 `ChatPanel.test.tsx` 的 bash 权限等待接线断言，补充 `useStreamingRenderPool.test.ts` 的空池停止 rAF 与增长后恢复断言

- **fix(renderer)**: 真正落地 askQuestion 卡死的接线修复 + 解除"面板开着发新消息"死锁（前序条目误标为已完成）
  - 勘误：上文 2026-06-29 `fix(renderer): 修复调用 askQuestion 后 UI 持续卡顿 / 卡死` 条目称 "`ChatPanel` 把 `isPausedForInput = pendingAskQuestion !== null` 传入 `MessageItem`"，但**该接线从未落地**——`MessageItem` 侧（prop / `streamingActive` / `areEqual` / 单测）已全部就绪，唯独 `ChatPanel.tsx` 渲染 `<MessageItem>` 时漏传 `isPausedForInput`。因此卡死现象实际未被修复，本次补上接线
  - 修复 #1（卡死主根因）：`ChatPanel` 渲染 `MessageItem` 时补 `isPausedForInput={!!pendingAskQuestion}`。等待用户回答期间 `streamingActive = isGenerating && !isPausedForInput` 为 false，`ThinkingBlock` 100ms 计时器与 `useStreamingRenderPool` 的 rAF 循环各自 cleanup 停转，消除渲染线程 churn（这正是"聊天区卡死、窗口仍能关/缩"的成因）
  - 修复 #2（隐蔽死锁）：用户在 askQuestion 面板仍开着时于输入框发新消息，旧实现只 `enqueuePendingMessage` 进 steering queue，而队列只在 `message_end` 时 drain、旧轮次又被未 resolve 的 askQuestion 阻塞 → 互等死锁。新增 `preSendGate`：发新消息前若有 pending askQuestion 先 `dismissAskQuestion`（resolve 空 answers），让旧轮次能正常走到 `message_end`，新消息照常 enqueue 等 turn boundary drain
  - 修复 #3（dismiss 后入队竞态）：`handleSend` 在 `await preSendGate()` 后若仍用本次 render 捕获的旧 `isGenerating` 决定 enqueue/send，会因 IPC 往返期间旧轮次已 `message_end`、`dispatchNextPending` 因队列为空提前 return 而错过 drain，新消息被塞进已结束的轮次队列、永久滞留。改为 await 后重读 `useChatStore.getState().isGenerating`：仍生成则 enqueue、已结束则直接 sendMessage
  - 缓存命中中性：本项目每次 `SEND_MESSAGE` 都 `dispose` 旧 loop 并从持久化历史重建 `context`，从不复用内存 loop；前缀缓存由 LLM 服务商按历史前缀命中。dismiss 路径让旧轮次正常完成（不 abort）、新消息走同一份历史重建，前缀不变，缓存不受影响
  - 测试：新增 `sendOrchestration.test.ts`（锁定 `preSendGate`：无 pending 不 dismiss / 有 pending 先 dismiss / 错误冒泡不静默吞）；新增 `ChatPanel.test.tsx`（接线测试：mock `MessageItem` 捕获 props，断言有 pending askQuestion 时收到 `isPausedForInput=true`、无 pending 时为 false——本次 bug 的本质就是接线漏传，故此测试是关键防线）；`MessageItem.test.ts` 补注释说明其只覆盖 `areEqual`、接线由 `ChatPanel.test.tsx` 保障。typecheck + 全量 1497 单测 + build 通过

- **feat(renderer)**: askQuestion UI 改造为底部 Dock + 工具状态卡片
  - 新增轻量工具状态卡片 `AskQuestionToolCard`，在消息流中显示 "询问用户 (askQuestion)" 运行/完成状态，不承载交互、不折叠、不暴露 JSON 参数
  - `AskQuestionPanel` 从消息流内部迁移为 composer 上方的 dock，复用 `chat-panel__composer-area` 布局并显式设置 `pointer-events-auto`
  - dock 形态精简 header：多题显示 `问题 N / M`，单题显示 `current.header` 或默认兜底；单题且非多选时选中选项后 120ms debounce 自动提交
  - `ChatPanel` composer placeholder 在提问期间变为"请先回答上方问题，再发送新消息（或输入排队）"，发送按钮逻辑不变以兼容 Steering Queue
  - 回归：保持 `isPausedForInput` 语义，`MessageItem.areEqual` 不新增 props；新增 `AskQuestionPanel` 10 个 renderer 单元测试
  - 验证：typecheck + build + 全量 1492 单测通过

- **fix(renderer)**: 修复调用 askQuestion 后 UI 持续卡顿 / 卡死
  - 现象：模型调用 askQuestion、提问面板打开等待用户回答期间，界面明显卡顿；性能录制显示满屏 `requestAnimationFrame` / `Recalculate Style` / React 调度器持续 churn（CPU 未打满但持续重渲染）
  - 根因：askQuestion 阻塞工具执行期间 `message_end` 不会触发，`isGenerating` 一直为 `true`，导致生成中消息的两个流式动画常驻循环永不停止——(1) `ThinkingBlock` 最后一个思考块 `active` 恒真，100ms `setInterval` 每秒 10 次重渲染（计时器还会一直往上涨）；(2) `useStreamingRenderPool` 的 rAF tick 无条件重排，即使待渲染池已空也每帧空转
  - 修复：引入"等待用户输入即暂停"语义。`ChatPanel` 把 `isPausedForInput = pendingAskQuestion !== null` 传入 `MessageItem`；`MessageItem` 用 `streamingActive = isGenerating && !isPausedForInput` 驱动流式动画（`isCurrentAssistantGenerating` / `isActiveThinkingBlock` / `parseThinking`），暂停时 `StreamingTextBlock` 收到 `isStreaming=false`、`ThinkingBlock` 收到 `active=false`，两个循环的 effect 各自 cleanup 停止。`isGenerating` 本身语义不变（轮次未结束、composer 仍显运行态、不显示回退按钮）。用户回答后暂停解除，流式动画对后续内容正常恢复
  - 测试：`MessageItem.test.ts` 新增 `isPausedForInput` 变化触发重渲染的回归断言；typecheck + 渲染相关单测全绿

- **fix(permissions)**: askQuestion 不再被误判为命令工具而要求"执行前确认"
  - 根因（与 2026-06-26 task/invoke_skill 修复同源）：askQuestion 在 `toolVisibility.ts` 未声明能力（落到 `unknown`），`rules.ts` 把 `unknown` 一律按 bash 处理 → default 模式下变成 `ask`，导致模型发起提问时先弹权限确认；同时 UI 因无显示名映射把卡片标题渲染成兜底的"运行自动化工具 (askQuestion)"
  - 修复：`toolVisibility.getToolCapability` 新增 `askQuestion` 分支归为 `readonly`（用户交互工具，无文件系统 / shell 副作用，所有模式直接放行、plan 模式可见可用）；`toolDisplay.ts` 补显示名"询问用户 (askQuestion)"与一句话摘要（取首题文本 + 多题题数）
  - 测试：`toolVisibility` 新增 askQuestion 归类回归用例，锁定不再退回 unknown；typecheck + 相关单测全绿

- **feat(agent)**: 新增 askQuestion 工具，模型可向用户结构化提问（多选项 / 单选多选 / 自定义输入 / 推荐项 / 多题向导）
  - 用途：模型遇到需要用户决策或补充偏好的场景时，调用本工具发起结构化提问，前端面板阻塞等待用户回答；用户回答后通过 IPC resolve 工具 Promise，模型收到格式化答案字符串继续推进
  - 阻塞链路复用 verification permission 模式（模块级 pendingMap + EventBus 推送 + IPC resolve）：`agentHandler` 维护 `pendingAskQuestions` Map，通过 `setAskQuestionHandler` 把"创建 Promise → 存 resolve → emit 事件 → IPC resolve"封装成回调，经 `AgentLoop.askQuestionHandler` → `toolBatchExecutor.buildToolContext` → `ToolContext.askQuestion` 透传进工具 execute
  - 三条兜底出口防止永久卡死：(1) 用户回答 / dismiss 走 `respond-ask-question`；(2) 用户在面板打开时发送新消息，`SEND_MESSAGE` 开头自动 guardFollowup 全部 dismiss；(3) 用户点击取消，`CANCEL_EXECUTION` 清理所有挂起请求
  - 子 agent 降级：`askQuestion` 回调只注入主 AgentLoop；task / skill fork 子 agent 不注入，工具 execute 命中降级路径返回 `askQuestion skipped: no askQuestion context.`
  - 改动文件：新建 `shared/askQuestion/types.ts`、`runtime/tools/askQuestionTool.ts` + `askQuestionDescription.ts`、`renderer/features/ask/AskQuestionPanel.tsx` + `.css`；修改 `tools/types.ts`、`agent/types.ts`、`shared/ipc/{channels,types}.ts`、`runtime/agent/AgentLoop.ts`、`runtime/agent/execution/toolBatchExecutor.ts`、`main/ipc/agentHandler.ts`（六处改动：模块级 Map + setAskQuestionHandler + forwardEventToRenderer + RESPOND_ASK_QUESTION + guardFollowup + CANCEL 清理 + 注册工具）、`renderer/stores/useAgentStore.ts`（5 个新方法 + reset 块补清空）、`renderer/App.tsx`（直接订阅 useAgentStore，不经 useAppStore 兼容层）、`renderer/features/chat/ChatPanel.tsx`（pendingVerificationRequest 块后追加面板渲染）
  - 验证：新增 13 个单元测试（5 个核心场景 + 8 个边界场景），全量 1477 用例通过；typecheck + build 双绿
  - 详见 `docs/askQuestion-落地方案.md`、`tasks/askQuestion工具落地todo清单.md`

## 2026-06-26

- **feat(permissions)**: bash 权限放行改为内联卡片，按钮直接长在命令卡片上（学 Windsurf）
  - 形态变更：去掉 composer 上方那张独立的浮动权限卡片，改为把「拒绝 / 允许 ▾」按钮直接渲染在消息流里对应命令卡片（ToolBox）底部，跟随消息一起滚动
  - 锚定机制：`permission_request` 事件新增 `toolCallIds` 字段，渲染层据此把放行条对应到具体卡片；一批连续 bash 合并授权时，按钮锚定到该批最后一张卡片，主按钮文案为「全部允许（N 条）」
  - 性能：ToolBox 通过 zustand selector 订阅，selector 命中返回稳定引用、否则返回 null，保证只有锚点卡片重渲染，其余卡片不受影响，符合轻量目标
  - 保留原有授权粒度下拉：仅本次 / 本会话 / 本项目永久 / 全局永久 / 始终拒绝
  - 删除已被取代的 `PermissionPrompt.tsx`/`.css`，新增 `InlinePermissionBar.tsx`/`.css`
  - 链路改动：`runtime/agent/types.ts`、`AgentLoop`、`permissionExtension`、`toolBatchExecutor`、`agentHandler`、`shared/ipc/types.ts` 透传 `toolCallIds`；typecheck 与权限/渲染相关单测全绿

- **fix(permissions)**: 派遣子代理 / 调用技能不再误触发权限拦截
  - 根因：`task`、`invoke_skill` 在 `toolVisibility` 里未声明能力（`unknown`），`rules.ts` 把 `unknown` 一律按 bash 类处理 → default 模式下变成 `ask`，导致派遣子代理 / 调用技能时弹出权限卡片（reason 还是通用的"命令执行"）
  - 本质：编排类工具本身没有文件系统 / shell 副作用，真正的副作用由子代理内部的 bash/write 各自走权限检查（经 `subAgentBridge` 桥接回父 UI）。在派遣层再拦一次属纯冗余，且与主流 agent 行为不一致
  - 修复：新增 `orchestration` 能力分类，`task`/`invoke_skill` 归入其中——default/auto 直接放行，plan 模式仍按非只读处理（deny + 隐藏，与现状一致，无回归）
  - 配套：`toolDisplay.ts` 给 `task`/`invoke_skill` 补显示名与头部摘要（展示子代理类型 / 技能名 + 任务摘要），卡片不再空白
  - 测试：`toolVisibility`、`PermissionManager` 新增编排类回归用例，全绿

## 2026-06-23

- **fix(agent)**: 工具调用方言改为 native 优先，根治 DeepSeek V4 DSML 泄漏与跨 provider 工具消息 400
  - 根因：旧策略对官方 OpenAI 兼容端点强制 inband XML，且只有一个通用 `<invoke>` 扫描器。DeepSeek-V4 输出原生 DSML（`<｜DSML｜invoke…>`），扫描器认不出 → 工具调用泄漏成正文、不执行。本质是层级错配：官方 `/chat/completions` 本就支持服务端函数调用，不该自己做 inband
  - `dialect.ts` 反转默认：native 优先，`XML_FORCED_FAMILIES` 收敛到仅 `ollama`；DeepSeek/Kimi/GLM/Qwen/MiniMax 官方端点统一走 native，由服务端解析各家格式（DSML 等）为结构化 `tool_calls`
  - 新增 `ModelConfig.toolDialect`（auto/native/xml）用户覆盖 + 设置 UI「工具调用方式」下拉，应对中转/本地端点
  - 空参护栏（`StopPolicyExtension`，`EMPTY_ARGS_LIMIT=2`）：连续多轮空参即中断并引导切 XML，替代旧的"全局退回 xml 防空转"
  - `sanitizeToolMessages`（发送前规整）：丢弃孤立 tool 消息、剥离无响应的 tool_calls，修复 Ollama→DeepSeek 切换后 `role 'tool' must be a response to...` 400
  - MiniMax 一致化：移出强制 xml 改走 native；inband 兜底加固 `MINIMAX_ARTIFACTS` 正则以识别 `<minimax:tool_call>` 命名空间外层，override 成 xml 时也不泄漏
  - 历史会话清洗：`stripLeakedToolMarkup` 在 `contextBuilder` 恢复 assistant 正文时剥离已泄漏的 DSML 残留，不破坏普通 `<`/`>` 代码
  - 测试：dialect / stopPolicy / contextBuilder / xmlToolScanner / toolFilter / serialization 同步更新，全量 1309 用例通过
  - 详见 `docs/工具调用方言根治方案-native优先.md`、`docs/DeepSeek-V4-DSML工具调用泄漏修复方案.md`

## 2026-06-20

- **Agent**: 最大工具调用轮数可配置，达到上限不再静默中断
  - 新增设置项 `maxToolRounds`（默认 100，范围 1~1000），可在「设置 → 通用」调整
  - 主 Agent 创建时从设置注入，替代写死的 20
  - 达到上限时下发提示文案，修复长任务“突然中止”无任何反馈的问题

## 2026-06-18

- **fix(agent)**: 根因修复——XML 方言下不应传 native tools 定义给模型
  - 真正根因：`AgentLoop` 不管 dialect 始终把 `tools` 作为 `body.tools`（native function calling 定义）发给 API。XML 方言的轻量模型（DeepSeek V4 Flash）同时收到 prompt 里"用 XML 格式调用"的指示和 API 层的 native tools 定义，两者矛盾导致模型混乱——模型被诱导走 native function calling 但能力不足以正确填充 `function.arguments`，返回空 `arguments: "{}"`，触发「缺少参数」死循环
  - 诊断证据：日志显示 `dialect: xml`，5 个 read 的 `arguments` 全是 `"{}"`，正文只有 19 字符普通文本（无 XML），reasoning 为空。模型完全没走 XML 路径，而是尝试 native 但填充失败
  - 修复：`AgentLoop.ts` 在 XML 方言下不传 `tools` 给 `modelPool.chat`（`nativeTools = dialect === 'xml' ? undefined : tools`）。工具定义仍在 system prompt 文本里恒定提供（由 `renderToolInventory` 渲染），不影响缓存 harness；强制模型走 XML 正文路径，消除 native tools 定义带来的混乱
  - `AgentLoop` 构造函数改进：从 `ModelClient.config` 读取 `modelId`/`baseUrl` 用于 dialect 判定（此前硬编码 `'primary'`，导致生产环境 modelId 丢失、dialect 可能误判）
  - `toolFilter.test.ts` 适配新行为：XML 方言断言不传 native tools（`undefined`），新增 native 方言（modelId='gpt-4o'）传全部 tools 的测试
- **fix(agent)**: 治本修复 native 协议下工具调用频繁报「缺少 path/filePath 参数」（前序修复，防御纵深保留）
  - 根因：部分模型 / 中转服务在 native function calling 协议下，把模型生成的 XML 工具调用原样塞进 `function.arguments` 字段且未做 JSON 转义。前端 `JSON.parse` 后 args 结构彻底错位——key 变成 `invoke name="edit"`、闭合标签残片 `/path`，value 是未闭合的 XML 片段。工具拿不到参数，报「缺少 path 参数」
  - 之前所有 XML 适配（`787b550` / `aaed462`）都只覆盖 XML inband 方言路径（`xmlToolScanner.ts`），完全没碰 native 路径；dialect 判定又会被含 `openai.com` 的中转 baseUrl 强制判成 native，导致换模型也踩同一坑
  - 新增 `src/runtime/agent/nativeArgsRepair.ts`：在工具执行前对 args 做检测与重解析。`needsRepair` 识别坏数据（含 XML 标签、非法 key）；`repairNativeArguments` 复用 `XmlToolScanner` 把损坏字符串重解析成结构化 args，取同名调用覆盖；`closeUnclosedParameters` 预处理未闭合的 `<parameter>`（真实模型常吐残缺 XML）；`coerceJsonLikeValues` 把数字 / 布尔 / JSON 数组字符串还原成对应类型，对齐 `parseXmlToolCalls` 行为
  - 接入点 `src/runtime/agent/toolBatchExecutor.ts:382`：`parseArgs` 之后、权限检查 / hook / 执行之前，确保下游全部拿到正确 args
  - 无法修复时保持原状，不破坏正常流程；对正常 native JSON 调用零开销短路
  - 第二层防御 `repairEmptyArgsFromContent`（AgentLoop 执行前）：覆盖"模型把参数写在 assistant 正文而非 function.arguments"的情况——toolCall.arguments 为空 `{}` 时，从正文扫描同名 XML / JSON 代码块调用补全；严格按工具名匹配，不 fallback（避免把 read 的参数塞给 bash）；清空补全后的正文残留避免 XML 标签展示给用户
  - 第三层修复（参数名别名兼容，直击"只有 read 失败"根因）：readTool / writeTool 此前只取 `args.path`，而 editTool 有 `filePath / path / file_path / file / filename / target_file / target` 七别名兼容。模型把路径放在 `file_path` 等别名下时，edit 能救、read 直接报「缺少 path 参数」——这就是为什么只有 read 失败、其他工具正常。给 readTool / writeTool 补齐与 editTool 一致的别名兼容，`path` 仍优先
  - 新增 `tests/unit/runtime/agent/nativeArgsRepair.test.ts`（27 例）；`readTool.test.ts` 补 8 例别名兼容测试；`toolBatchExecutor.test.ts` 补 3 个端到端集成测试

## 2026-06-17

- **fix(streaming)**: XML 方言模型（DeepSeek/GLM/Kimi/Qwen/MiniMax）写文件时文件卡片恢复逐字流式渲染
  - 根因：这些模型把工具调用以 `<invoke><parameter>` 写在正文里，SSE 只有 `text_delta`；旧逻辑在流式结束后对整条正文做一次全量解析，只 emit `tool_call` 终态，从不发 `tool_call_delta`，导致前端文件卡片等整条回复结束才一次性弹出
  - 把 `src/runtime/agent/xmlToolScanner.ts` 从「全量正则解析器」重写为「增量状态机」：`feed()` 逐块产出 `text` / `toolStart` / `toolArgDelta` / `toolEnd` 事件，buffer 只保留未确定语义的尾部，标签跨 chunk 切断、参数值跨 chunk、XML entity、MiniMax 占位符均正确处理；收紧规则——仅匹配 `invoke/parameter` 已知标签名，正文中的 `<div>` / `<T>` 不被误判
  - `src/runtime/agent/AgentLoop.ts` 流式循环接入扫描器：`text_delta` → `scanner.feed()`，把事件转成现有 `tool_call_start` / `tool_call_delta` / `tool_call`，前端零改动复用 `argumentsRaw` 流式通道；参数增量用 `JSON.stringify(delta).slice(1,-1)` 重新序列化为 JSON 片段，拼起来是合法 JSON；正文剥离标签，`assistantContent` 只含纯正文
  - 工具执行依据用 scanner 最终权威值：`ChatToolCall.arguments`（`executeToolBatch` 据此执行）取 `scanEvent.arguments` 而非流式片段拼接——entity（`&lt;` 等）被 SSE token 边界切开时，流式片段逐段转义会累积成字面 `&lt;`，而 scanner 的 `finalDecodeArgs` 在 `toolEnd` 时正确还原成 `<`，避免写入文件内容损坏
  - native 路径（Claude/GPT）完全不触发扫描器，零影响；XML 方言保留全量解析兜底补漏，scanner 已识别的调用不会重复 emit
  - 新增 `tests/unit/runtime/agent/agentLoopXmlStreaming.test.ts` 端到端集成测试（13 例，含 entity 跨 chunk 切分的执行数据正确性守护）；`xmlToolScanner.test.ts` 改造为增量测试（45 例，含逐字符 feed、chunk 切断、entity、兜底等价性）

- **fix(composer)**: 修复选中 skill 后无法发送带参数消息的问题
  - `SkillAC` 的 `/` 自动补全浮层此前只要输入以 `/` 开头且能匹配候选就一直打开；选中 skill 后继续输入参数时，每次 Enter 都被浮层拦截并把输入框重置回 "/skillname "，导致参数被吞、消息永远发不出去
  - 进入参数阶段（输入出现任意空白字符）后即关闭浮层，Enter/Tab 回归发送路径；纯 slash 命令阶段的选中能力不变
  - 新增 `tests/unit/renderer/SkillAC.test.tsx` 交互层回归测试，覆盖纯命令选中、参数阶段不拦截、Tab 与多行等场景

## 2026-06-15

- **fix(agent)**: 收口 session context v4 —— 修复工作区锚点误判、旧会话错误 prompt 迁移与 compaction 提示真实下发
  - `AgentLoop` 改为按完整 session-context 前缀逐字节比对锚点，只扫描 user 消息，避免 working directory 前缀子串误判与 assistant/tool 回显误命中
  - `agentHandler` 对已知旧版 `frozenSystemPrompt` 做定点归一化，避免历史会话继续沿用缺失或错误的 session context 文案
  - `OpenAICompatibleModelClient` 新增受控 `includeInternalMessages` 选项，允许 compaction 临时提示正文进入真实 API，同时继续剥离 `internal` 字段
- **test**: 补充 session context 跨天重注、前缀路径切换、compaction 真实发送与 legacy prompt 归一化回归测试
- **feat(agent)**: 根据模型方言选择工具调用格式，彻底修复 MiniMax-M3 等国产模型工具调用失败
  - 新增 `src/runtime/model/dialect.ts`：Claude / GPT / o 系列走原生 `tool_calls`；MiniMax / Kimi / GLM / DeepSeek / Qwen / 未知模型走 XML inband
  - 新增 `src/runtime/agent/xmlToolScanner.ts`：从 assistant 正文中扫描 `<invoke name="..."><parameter name="...">...</parameter></invoke>`，并清理 MiniMax `]<minimax>[` 占位符
  - 新增 `src/runtime/agent/toolPromptRenderer.ts`：根据方言渲染 system prompt 中的工具目录（native 只列名；xml 给出完整 XML 调用示例和规则）
  - 重写 `src/runtime/agent/modePrompt.ts`：`buildStableSystemPrompt()` 按方言、工作区、工具定义动态生成 prompt，并继续归一化已知旧版错误 prompt
  - 更新 `src/main/ipc/agentHandler.ts`：创建 AgentLoop 前按当前模型方言生成 system prompt
  - 更新 `src/runtime/agent/AgentLoop.ts`：流式响应结束后优先用 XML scanner 解析正文工具调用，保留 JSON fallback 作为兜底
  - 更新 `src/renderer/stores/useChatStore.ts`：前端清理 MiniMax 占位符和行内伪工具调用，避免界面乱码
  - 新增单元测试：`xmlToolScanner`、`dialect`、`toolPromptRenderer`；更新 `modePrompt` 测试

## 2026-06-14

- **fix(agent/checkpoints)**: 全面 bug 修复 15 项（C1–C6 / I1–I5 / S1/S2/S4/S5），覆盖数据丢失、资源泄漏、安全边界、状态隔离四类
  - **P0 数据丢失**
    - C1 压缩保留工具结果：`onCompaction` 把独立 tool 消息的内容合并回 `SessionToolCall.result`，避免重启加载时 `contextBuilder` 跳过 tool message 触发 OpenAI 400
    - C4+ 空闲压缩 abort 不再覆盖用户新消息：`runCompaction` 增加 `abortSignal` 参数，在替换 context / 调 onCompaction 前检查；移除 `prevContext` 快照回滚逻辑
    - C2 bash 流二进制损坏：snapshot 改 Buffer 读取、`recordBashChange` 接收 Buffer、`restore.ts` 全部去掉 utf8 编码读写，二进制文件字节级回退
  - **P1 资源生命周期 + 安全边界**
    - C3 subLoop 资源释放：`AgentLoop` 新增 `dispose()`（cancel idleTimer、reject pending permissions），task / skillFork finally 调用
    - C5 bash workdir 边界校验：`resolveWorkdir` 用 `relative + isAbsolute` 拒绝越界（绝对路径 / `..` 前缀）
    - C6 zip bomb 防护：`extractZip` 加文件数 / 总大小累计上限；`downloadHttpsToFile` 流式下载 + Content-Length 预检 + 超限清理
  - **P2/P3 状态隔离**
    - I1 `readState` 从模块级单例改为 `ToolContext` 实例字段（参考 Claude Code `ToolUseContext.readFileState`）：`toolBatchExecutor` 注入，sub agent 用 `clone()` 深拷贝
    - I2 `ROLLBACK_MESSAGE` 回退后清空 readState：避免陈旧快照误导后续 edit 校验
    - I3 创建新 AgentLoop 前 `dispose()` 旧的，避免遗留 IdleCompressionTimer
    - I4 危险命令黑名单补 `--recursive` / `eval` / `source` / 反引号替换执行
    - I5 `onCompaction` 中 sessionStore.load 失败时 `console.error`，不再静默丢压缩
  - **P4 体验**
    - S1 error / cancel 状态下不启动 idleTimer，避免后台压缩污染状态
      - catch 异常 / finishMessageRound cancel：不启动
      - fork 错误 / context_overflow 失败 / 模型错误重试耗尽：全部取消已存在的 idleTimer，避免之前后台残留 timer 触发
    - S2 `waitForChildProcess` 改监听 `close` 事件，去掉 100ms 经验延迟，30s 安全兜底
    - S4 `contextBuilder` 在 `tc.result === undefined` 时打 warning，方便发现 C1 类 bug
    - S5 `UNIMPLEMENTED_FIELDS` 提示仅 dev 环境显示，生产静默
- **test**: 新增 10 个 regression test（C2 二进制回退、C5 workdir 边界、C6 zip bomb、I1 readState 隔离 + clone、S1 error/overflow 不启动 idleTimer + 正常路径基线），全部 1005 测试通过

## 2026-06-12

- **feat(third-party-skills)**: Task 13 — Claude Code 技能只读同步至 `~/.nova/imported/claude-skills/`；`loadThirdPartySkills` 开关（默认开）；优先级 `project > global > third_party_claude > builtin`
- **feat(skill-create)**: Task 7 — `CreateSkillDialog`（slug 校验、description 计数、blank/new/onboard 模板、全局/项目位置）；IPC `skill:get-body`
- **feat(skill-import)**: Task 8 — `SkillService.import`（zip 解压 + https URL 30s 超时）；`SkillImportBar`（选文件/拖拽/URL）；IPC `skill:pick-import`；CLI `scripts/install-skill.mjs` / `scripts/package-skill.mjs`
- **chore(deps)**: 新增 `yauzl`、`gray-matter`（zip 解压 + YAML frontmatter）
- **fix(skills)**: frontmatter 改用 gray-matter/js-yaml + Kilo 式 fallback，修复第三方 skill（如 autoplan）description 块标量/冒号值解析
- **feat(settings)**: Task 5 设置弹窗改版 — 左右布局（56rem 固定高度）/ Rules / Skills / Subagents 四区；IPC `settings:*` / `rules:*` / `subagents:*`；左下角入口改名为「设置」
- **feat(skillac)**: Task 6 SkillAC — `/` 自动补全 Portal 浮层，Nova 暖色主题，评分 100/80/60（字符回退要求 query 全字符命中）

## 2026-06-11

- **feat(skills)**: Task 3/4 — 内置技能 + SkillService IPC
  - 内置 4 个核心 skill（`onboard` / `skill-creator` / `skill-add` / `new`）置于 `.nova/skills/`，构建时复制到 `out/main/.nova/skills`
  - `SkillService` 单例：`load/reload/list/create/delete/toggle`；启停持久化 `~/.nova/skill-state.json`；`import/export` 暂为 stub
  - IPC `skill:*` + preload `window.nova.skill`；应用启动即加载 builtin，工作区切换自动 reload 并推送 `skill:changed`
  - `ChatPanel` 改用 `window.nova.skill`；移除已无调用方的 `list-skills` 通道
  - 新增 `npm run validate:skills` 校验内置 skill frontmatter
- **fix(ui)**: Recovery 管线审查修复 — `recovery_state` IPC 截断 `snapshot`（`RendererRecoveryState`）；`RecoveryBanner` 补充 `failed` 状态；`handleError` 同步清理恢复状态（error 路径无 message-end）
- **feat(ui)**: Agent 事件管线 UI — Hook 错误与 Recovery 恢复状态接通渲染端
  - IPC 新增 `agent:hook-error`、`agent:recovery-hint`、`agent:recovery-state` 三通道；`agentHandler.forwardEventToRenderer` 映射 runtime 事件
  - `useChatStore` 新增 `recoveryState` / `recoveryHints` / `hookErrors` 及对应 handler；`message-end` 时按 messageId 清理
  - 新建 `RecoveryBanner`：重试（橙色）、上下文压缩（蓝色）、Hook 异常（警告色）；集成于 `ChatPanel` 输入框上方（对齐 Cursor / Windsurf composer 状态条）
  - 补充 `forwardEventToRenderer` 与 store handler 单测

## 2026-06-10

- **feat(hooks)**: 实现 9 事件 `HookManager` 并接入 `AgentLoop` 主循环
  - 新增 `src/runtime/agent/HookManager.ts`：顺序执行 / 提前退出 / 累积 patch / 顺序变换四种策略，handler 异常 swallow
  - `AgentLoop` 在 message_start、beforeAgentStart、context、preChat、preToolUse、postToolUse、postMessage、onError、onCancel 锚点注入 hook
  - `toolBatchExecutor` 支持 `preToolUse` 拦截与 `postToolUse` 结果变换
  - `types.ts` 新增 `hook_error` 事件；`agentHandler` 启动时注册 `onMessageStart` 示例日志
- **feat(skills)**: 实现 `SkillRegistry` + `invoke_skill` 工具 + 系统提示词注入
  - 扫描 `~/.nova/skills` 与项目 `.nova/skills`，frontmatter 解析，`buildSkillContext` 注入 `<skills>` 段
  - slash 命令 `/name` 展开为自然语言提示（由 LLM 主动调 `invoke_skill`）；`ChatPanel` 输入 `/` 时展示候选下拉
- **feat(agent)**: 6 层 `SystemPromptBuilder` + `RecoveryStateMachine`（继续/重试/恢复三态）
  - `projectRulesDiscovery` 扫描 AGENTS.md / CLAUDE.md / .cursorrules
  - 模型临时错误指数退避重试；context overflow 走 recovering + `recovery_hint` 事件
- **feat(agent)**: 内置 explore/code 子代理 + `task` 工具 + 三层隔离
  - `SubAgentConfig` 内置规格 + `~/.nova/subagents/*.json` 自定义
  - `task` 工具串行执行；子代理隔离 ToolRegistry / PermissionManager / Checkpoint（不注入 checkpoint）
  - 子 EventBus 收集摘要；`permission_request` 经 `subAgentBridge` 以 `sub:` 前缀转发父 UI 并路由响应
  - `SubAgentPermissionBridge` 实例级绑定；task 结束 / cancel 时 `clearForLoop` / `clear`

## 2026-06-08

- **perf**: 渲染进程 OOM 防护 — 截断 + 折叠 + LRU 裁剪 + 按需加载
  - `StreamingFileCard.tsx`：running 时自动展开，完成后自动折叠；超过 240 行截断展示
  - `DiffViewer.tsx`：hunk 超过 500 行截断；pending 状态自动展开
  - `useChatStore.ts`：消息窗口 LRU 裁剪（240 条上限，保留尾部 80 条）；流式 delta 原地 `+=` 拼接减少 GC；取消 `selectSession` 全量预加载 diff，改为 `MessageItem` 挂载时按需加载
  - `highlightCache.ts`：`highlightLine` 结果的 LRU 缓存（2000 条上限），避免重复语法高亮计算
  - `streamDeltaBuffer.ts`：简化为单 timer + 16ms 文本 / 300ms 工具参数两级节流

## 2026-06-07

- **refactor**: MessageItem 让 `StreamingFileCard` 的 `argumentsRaw` / `args` 通道互斥传递（Step 2 收尾）
  - `src/renderer/features/chat/MessageItem.tsx`：渲染 `StreamingFileCard` 时根据 `block.argumentsRaw` 是否存在二选一传 `argumentsRaw` 或 `args`，不再同时传两份。让组件级 `React.memo` 在流式期严格命中（仅当 `argumentsRaw` 字符串变长才失效），finalize 时 `argumentsRaw` 字段被 store 删掉自动切换到 `args` 通道，只在那一帧触发一次重渲染
  - `src/renderer/features/chat/StreamingFileCard.tsx`：把 `StreamingFileCardProps` 改为 `export`，让 MessageItem 可以基于类型构造互斥的 props 对象（类型层面就保证两个通道不会同时存在）
  - **测试**：在 `StreamingFileCard.test.tsx` 新增 2 个用例（流式期同 `argumentsRaw` 引用 memo 命中、完整闭合的 `argumentsRaw` 正确解析且不高亮）
- **refactor**: 移除冗余的 `streamDeltaScheduler` 中间层，buffer 直连 store（Step 3）
  - 删除 `src/renderer/lib/streamDeltaScheduler.ts`（119 行）：rAF 聚合层与 `useStreamingRenderPool` 节奏叠加 1~2 帧，且 buffer 自身已按 16ms / 300ms 节流，再叠一层 rAF 收益不抵复杂度
  - 删除 `tests/unit/renderer/streamDeltaScheduler.test.ts`（186 行）
  - `src/renderer/App.tsx`：`createStreamDeltaBuffer` 的 onFlush 直接调 `useChatStore.getState().applyStreamDeltas(batch)`；清理函数里删 `flushStreamDeltasNow()` 与 `resetStreamDeltaScheduler()`；message-end / error / agent:tool-call 路径只剩 `buffer.flushNow()`，少 1 帧延迟
  - `src/renderer/stores/useChatStore.ts` / `useAppStore.ts`：清理 `@deprecated` 注释里对 `streamDeltaScheduler` 的引用，改写为「buffer 在 App 端直接喂批量 delta」
- **perf**: `StreamingFileCard` 流式期降级为纯文本 + `argumentsRaw` props 稳定化（Step 2）
  - `src/renderer/features/chat/StreamingFileCard.tsx`
    - props 改接 `argumentsRaw?: string`（primitive 字符串），配合 `useMemo` + `parsePartialToolArgs` 在内部解析为 `args`；保留 `args?` 字段作为旧调用方兼容回退
    - `running` 阶段不再调用 `highlightLine` 做 token 级高亮，每帧少 N 次正则匹配（CSS 大文件 200+ 行常见）；`success` / `error` 才一次性高亮，与 `MarkdownRenderer` 的 `isStreaming` 降级思路一致
    - `previewContent.split('\n')` 用 `useMemo` 缓存，避免每次重渲染重复 split
  - `src/renderer/features/chat/MessageItem.tsx`：渲染 `StreamingFileCard` 时同时传 `argumentsRaw` 与 `args`（block 已有字段，原样透传）
  - **测试**：新增 `tests/unit/renderer/StreamingFileCard.test.tsx`（7 用例）覆盖 running 不高亮、success 高亮、status 切换、partial JSON 解析、`argumentsRaw` vs `args` 兼容、edit 工具新 schema、memo 命中
- **perf/fix**: 消息级 `_revision` 精细 memo + 修复流式打字机与工具参数竞态
  - **消息级精细 memo（渲染瓶颈根因修复）**
    - `src/renderer/stores/types.ts`：`ExtendedMessage` 新增内部 `_revision` 字段（不持久化、不进 IPC）
    - `src/renderer/stores/useChatStore.ts`：新增 `bumpRevision()`，所有消息 mutate 路径统一 bump `_revision`，新建 / 恢复消息初始化为 0
    - 新建 `src/renderer/features/chat/MessageItem.tsx`：从 ChatPanel 抽出单条消息渲染，`React.memo(areEqual)` 只比 `_revision` 等 primitive/reference，流式期间仅当前生成的消息重渲染，历史消息整盘跳过
    - 新建 `src/renderer/features/chat/ToolBox.tsx` / `AssistantPendingIndicator.tsx`：从 ChatPanel 内联抽出
    - `src/renderer/features/chat/ChatPanel.tsx`：`messages.map` 改为渲染 `<MessageItem>`，回调用 `useCallback` 稳定引用；清理失效 import
    - `src/renderer/features/chat/StreamingTextBlock.tsx`：补 `React.memo`
  - **修复流式打字机首次挂载失效**：`src/renderer/hooks/useStreamingRenderPool.ts`
    - 流式中首次挂载时 `renderedLength` 从 0 起算（此前直接 = targetLength 导致 pool=0，打字机从未启动）；非流式仍直接显示完整内容
    - 默认 `requestFrame/cancelFrame` 提到模块级常量，避免 rAF tick effect 频繁重启
  - **修复工具参数竞态导致的「未命名文件」**（严重）
    - 根因：工具参数 delta 走 300ms 缓冲，最终 `agent:tool-call`（完整 args）走 store 直通；最终事件先写入完整 args 后，缓冲残留的 partial delta 才 flush 并用残缺解析覆盖，导致 `path` 丢失
    - `src/renderer/App.tsx`：`agent:tool-call` 处理前先 `buffer.flushNow()` + `flushStreamDeltasNow()`，再写完整 args
    - `src/renderer/stores/useChatStore.ts`：`applyStreamDeltas` 防御兜底——tool block 已 finalize（`argumentsRaw === undefined`）则跳过 partial 覆盖
  - **测试**：新增 `MessageItem.test.ts` / `revisionBump.test.ts` / `applyStreamDeltas` 竞态回归用例；对齐 `useStreamingRenderPool.test.ts` 首挂载断言

## 2026-06-06

- **refactor**: Store 拆分 + 流式输出优化 + 取消机制 + 渲染池 + Steering Queue
  - **Phase 1 Store 拆分**：1118 行 useAppStore.ts 拆为三个职责清晰的子 store + 兼容层
    - 新建 `src/renderer/stores/types.ts`：跨 store 共用类型（ExtendedMessage / ExtendedToolCall / RendererMessageBlock / PendingPermissionRequest / MessageDiffCache / SessionUsageStats 等）
    - 新建 `src/renderer/stores/useChatStore.ts`：消息 / 会话 / 消息索引 / 流式 handler / diff 缓存 / markRunningAsCancelled / applyStreamDeltas
    - 新建 `src/renderer/stores/useAgentStore.ts`：Agent 运行时 / 权限 / 取消 / 验证权限
    - 新建 `src/renderer/stores/useSettingsStore.ts`：ModelConfig / currentProject / currentMode / sessionUsage / contextLimit / isConfigModalOpen
    - 新建 `src/renderer/stores/selectors.ts`：跨 store selector（selectSupportsVisionFromConfig）
    - 改造 `useAppStore.ts` 为薄兼容层：setState 按字段归属分发到子 store；hook 形式订阅并合并三个子 store
    - `src/renderer/features/chat/ChatPanel.tsx`：所有 `useAppStore(state => ...)` 拆为从 useChatStore / useAgentStore / useSettingsStore 直接订阅
  - **Phase 2 数据层缓冲**：高频 SSE delta 改为批量写入，避免 kHz 级 React 重渲染
    - 新建 `src/renderer/lib/streamDeltaBuffer.ts`：时间窗口缓冲（文本 16ms / 工具参数 300ms），关键时点 flushNow；thinking→text 切换时自动 flushNow 避免块顺序错乱
    - 新建 `src/renderer/lib/streamDeltaScheduler.ts`：模块级 pending queue + rAF 聚合；新增 `scheduleStreamDelta` 统一 delta 入口，让 buffer 在 onFlush 中遍历 batch 投递，避免直接调 apply 绕过 rAF 层
    - `src/renderer/App.tsx`：thinking / text / tool-call-delta 三个高频事件改为走 buffer；message-end / error 前 flushStreamDeltasNow；handleMessageEnd 异常 catch 后不再静默吞掉
    - `useChatStore.applyStreamDeltas` 改为先按 messageId 聚合再处理（O(N²) → O(N) 数组拷贝）
  - **Phase 3 取消机制改造**：前端只发信号，不再手动擦状态
    - `src/runtime/agent/types.ts` / `src/runtime/agent/AgentLoop.ts`：`message_end` 事件新增 `interrupted?: boolean`，仅在 cancel 路径时携带
    - `src/shared/session/types.ts` / `src/runtime/sessions/types.ts` / `src/main/ipc/sessionMessageMapper.ts`：`Message` 与 `SessionMessage` 新增 `interrupted` 字段，持久化到 SessionStore 后下次加载 UI 仍能区分
    - `src/shared/ipc/types.ts` / `src/main/ipc/agentHandler.ts`：IPC `agent:message-end` 透传 `interrupted` 字段
    - `useChatStore.handleMessageEnd` 接受 `interrupted` 参数：中断时把该消息的 running tool 块标记为 error、清空 streamingToolArgs、标记消息 interrupted
    - `useAgentStore.cancelExecution` 改造为发信号 + 5s 兜底超时（仅当 currentGeneratingMessageId 仍是取消时那条才触发 markRunningAsCancelled，避免误杀 dispatchNextPending 派发的新消息）
  - **Phase 4 渲染池**：从"段落跳跃"改为"平滑打字机"
    - 新建 `src/renderer/hooks/useStreamingRenderPool.ts`：targetLength / renderedLength 双轨 + rAF tick，getCatchupStep 算法（小池固定 220 chars/s、中池 14%、大池 20%、超大量 28% 但不超过 3600 chars/帧）；支持 `agile` / `elegant` 两种风格
    - 新建 `src/renderer/features/chat/StreamingTextBlock.tsx`：封装 useStreamingRenderPool + MarkdownRenderer，render pool tick 时通过 `onRenderPoolTick` 回调通知外部
    - `src/renderer/features/chat/ChatPanel.tsx`：text block 渲染路径切换到 StreamingTextBlock；自动滚动从监听 messages 改为监听 render pool tick
  - **Phase 5 Markdown 优化**：`src/renderer/features/chat/MarkdownRenderer.tsx`
    - 提取模块级 `STATIC_MARKDOWN_COMPONENTS` 常量 + `REMARK_PLUGINS`，引用稳定
    - 关键修复：pre 组件移到 `useMemo` 内部拼装并把 `isStreaming` 闭包进 CodeBlock，确保流式期间代码块真正跳过 `highlightLine` 逐行 token 解析
    - CodeBlock 接受 `isStreaming` prop：流式期间纯文本展示，结束后正常高亮
  - **Phase 6 Steering Queue**：允许在 Agent 运行期间输入消息，turn boundary 自动 dispatch
    - `useChatStore` 新增 `pendingUserMessages: Array<{ text; images }>` 队列（上限 20 条）+ `enqueuePendingMessage` / `removePendingMessage` / `clearPendingMessages` actions
    - `handleMessageEnd` / `markRunningAsCancelled` 末尾调用 `dispatchNextPending`（async）：FIFO dequeue 队首消息并 sendMessage
    - ChatPanel textarea 在 isGenerating 期间不再 disabled，placeholder 提示"输入将进入排队队列"；新增 steering-queue 提示组件展示当前排队项
  - **测试**：新增 `streamDeltaBuffer.test.ts` (12) / `streamDeltaScheduler.test.ts` (8) / `applyStreamDeltas.test.ts` (9) / `useStreamingRenderPool.test.ts` (16) / `steeringQueue.test.ts` (7) / `cancelRaceCondition.test.ts` (2) / `AgentLoop.test.ts` +2 共 56 个新测试
  - 架构依赖方向：useChatStore / useAgentStore / useSettingsStore 通过 `getState()` 单向读跨 store；useAppStore 兼容层做合并视图，按 KEY_OWNERSHIP 表把 setState 分发到对应子 store
  - **代码审查后修复**：
    - C1：streamDeltaBuffer 的 onFlush 改为遍历 batch 调 `scheduleStreamDelta`，让 rAF 聚合层真正生效
    - C2：MarkdownRenderer 的 pre 组件从模块级常量移到 useMemo 内部，捕获 isStreaming 传递给 CodeBlock
    - I1：5s 兜底定时器检查 currentGeneratingMessageId 与取消时是否一致，避免误杀新消息
    - I2：补全 .steering-queue* CSS 样式（淡蓝虚线框、列表项、删除按钮）
    - I3：streamDeltaBuffer 增加 thinking→text 切换点检测，第一次 pushText 紧跟 thinking 时立即 flushNow
    - I4：App.tsx 改用 Promise.resolve(...).catch 包裹 handleMessageEnd 避免异步异常静默
    - I5：applyStreamDeltas 改为先按 messageId 聚合再统一处理消息引用，消除 O(N²) 数组拷贝
    - I6：useAppStore.setState 改为基于子 store 的 `Partial<ReturnType<typeof getState>>` 类型断言，移除 `as never`
    - S1：pendingUserMessages 上限 20 条防 OOM
    - S2：移除 StreamingTextBlock 的 data-render-pool-* debug 属性
    - S3：parseThinking 参数从 any 改为 `Pick<ExtendedMessage, 'id'> & { thinking?; content }` 精确类型
  - **第二轮代码审查后修复**：
    - C1-1：App.tsx 清理函数在 `buffer.flushNow()` 之后追加 `flushStreamDeltasNow()`，再 dispose / reset scheduler，确保 HMR / Strict Mode 二次 effect 之前最后一批 delta 不丢失
    - C1-2：`useChatStore` 的 `handleThinkingDelta` / `handleTextDelta` / `handleToolCallDelta` 在接口和实现处都标注 `@deprecated`，新代码必须走 `applyStreamDeltas` 路径
    - C2-1：ChatPanel.tsx 旧渲染路径（无 blocks 的消息）补上 `isStreaming={isCurrentAssistantGenerating}`，保证 API 契约完整
    - I1-1：5s 兜底定时器句柄保存到模块级 `cancelFallbackTimer`，`useChatStore.handleMessageEnd` / `markRunningAsCancelled` 完成后通过 `useAgentStore.clearCancelFallback()` 显式 `clearTimeout`，避免空跑 5s
    - I1-2：cancelledMessageId 为 null 时跳过启动兜底定时器（双击取消、刷新后立即点击场景）
    - I1 顺手：去掉冗余的 `+ 1000ms` 时间窗容差（定时器本身就是 5s 触发）
    - I5-1：`useChatStore.applyStreamDeltas` 的 toolCall 分支重构为一次性 `findIndex` 取出 toolBlock 与 partialArgs，避免在 `toolCalls.map` 里重复 `find` 两次 + 重复 `parsePartialToolArgs` 两次
  - **第二轮新增测试**：
    - `MarkdownRenderer.test.tsx` (新文件，4 测试)：C2 修复 — 验证 isStreaming=true 时代码块不输出 .diff-token span，isStreaming=false 时正常高亮；翻转时渲染路径正确切换
    - `useStreamingRenderPool.test.ts` +3：流式期间 fullText 持续增长时 tick 真正推进 renderedLength；追赶完成后再次增长 poolSize 重现非零；tick 单调递增不倒退
    - `applyStreamDeltas.test.ts` +3：混合 batch（多 messageId text + toolCall）一次 setState 各自合并；同 messageId thinking+text+toolCall 顺序保留；toolCallStart 后到的 text + toolCall delta 正确处理
  - **vitest.config.ts**：include 改为 `['tests/**/*.test.ts', 'tests/**/*.test.tsx']` 支持 tsx 测试
  - **第三轮审查后建议补全**：
    - `useAppStore.ts` 聚合接口中 `handleThinkingDelta` / `handleTextDelta` / `handleToolCallDelta` 补 `@deprecated` JSDoc（与 useChatStore 对齐），测试代码通过 useAppStore 调用时也能看到弃用提示
    - `App.tsx` 清理函数顺序调换：先解绑所有 IPC 监听器，再 flushNow → flushStreamDeltasNow → buffer.dispose → reset scheduler，避免清理过程中又有新 delta 进入
    - `cancelRaceCondition.test.ts` +4 测试：cancelledMessageId 为 null 时不启动兜底定时器；handleMessageEnd 正常完成后兜底定时器已被 clear；clearCancelFallback 单独调用是 no-op；markRunningAsCancelled 路径同样清除兜底定时器

## 2026-06-05

- **fix**: 修复 Windows 上 `edit` 反复报 "File has not been read yet" 引发的死循环、卡顿与渲染进程 OOM 白屏
  - `src/runtime/tools/editTool.ts`：`readState` 的 Map 键改为规范化键（`path.normalize` 折叠分隔符 + win32 转小写）。根因是 Windows 文件系统大小写不敏感，但 `read` 写入键与 `edit` 查询键可能因盘符/路径大小写（`D:\` vs `d:\`）不一致而错配，导致 `edit` 误判未读、模型陷入 `read→edit→失败→read` 无限重试
  - `src/runtime/tools/writeTool.ts`：`write` 成功后回种 `readState`（规范化内容 + 写入后 mtime），消除 `write → edit("未读取") → read → edit` 的多余往返；远程/自定义 ops 取不到本地 mtime 时静默跳过
  - `src/runtime/agent/AgentLoop.ts` + `src/runtime/agent/toolBatchExecutor.ts`：新增「相同工具调用（名称 + 参数一致）连续失败 3 次熔断」，命中后停止本轮并下发「已自动中断」提示，避免空转烧满 `maxToolRounds` 并向渲染端灌入海量事件；失败判定改用 `ToolExecutionOutcome.failed` 结构化标记（而非从中文 `resultText` 前缀反推），文案本地化不会让熔断失效，并能覆盖"未注册工具"等不以"工具执行失败"开头的失败；参数每轮不同（正常迭代修复）不会被误伤
  - `src/renderer/features/chat/MarkdownRenderer.tsx` / `StreamingFileCard.tsx` / `ThinkingBlock.tsx` / `ChatPanel.tsx(ToolBox)`：重型渲染组件加 `React.memo`。此前每个流式增量都会让全部历史消息重新做 Markdown 解析与逐行语法高亮，长循环下撑爆 Blink/Oilpan 堆导致白屏 OOM；memo 后仅当前活动消息重渲染
  - `src/renderer/features/chat/StreamingFileCard.tsx` / `partialJsonArgs.ts` / `toolDisplay.ts`：适配 `edit` 新 schema（`filePath` + `edits[].oldText/newText`），修复 edit 卡片显示「未命名文件」、文件名与新内容为空的问题，同时兼容旧 `path`/`old`/`new` 格式
  - `tests/unit/runtime/AgentLoop.test.ts` / `tests/unit/runtime/tools/editTool.test.ts` / `tests/unit/renderer/partialJsonArgs.test.ts`：新增熔断（含未注册工具）、`readState` 键大小写无关（win32）、`write→edit` 免读、edit 新 schema 解析共 8 个回归用例

- **feat**: 新增 `todo_write` 工具：把"当前计划"显式外化为会话级持久化状态
  - `src/shared/todo/types.ts` + `src/runtime/tools/todoView.ts`：`TodoItem` / `TodoViewInfo` 数据模型与紧凑视图算法（移植自 kilocode `TodoView.calculate`）
  - `src/runtime/tools/todoWriteTool.ts` + `src/runtime/tools/todoWriteDescription.ts`：模型可调用的 `todo_write` 工具，工具描述是模型行为的唯一合同，含 7 条"应该用"、4 条"不要用"反例与状态机规则
  - `src/runtime/sessions/types.ts` + `SessionStore.ts`：`SessionData` 新增 `todos` / `lastTodoWrite` 字段；`getTodos` / `updateTodos` 旧格式会话向后兼容
  - `src/runtime/tools/types.ts` + `src/runtime/agent/toolBatchExecutor.ts` + `AgentLoop.ts`：`ToolContext` 新增 `sessionStore?` / `sessionId?` / `eventBus?` 可选字段并透传，`AgentLoop` 新增 `setSessionContext` 注入接口
  - `src/runtime/agent/types.ts` + `src/shared/ipc/channels.ts` + `types.ts` + `agentHandler.ts`：新增 `todos_updated` 事件（不参与 AgentLoop 主流程状态机，仅给渲染端订阅）
  - `src/shared/session/toolVisibility.ts`：`todo_write` 归类为 `readonly`（写的是会话元数据，不动文件系统）
  - `src/runtime/tools/index.ts` + `agentHandler.ts`：`todo_write` 注册到 `ToolRegistry`
  - `src/renderer/features/todo/`：`useTodoStore`（按 sessionId 隔离）+ `TodoPanel`（full / compact 两种模式，含折叠信息行）+ `TodoItemRow`（状态图标 + 优先级 chip + 改行高亮）
  - `src/renderer/App.tsx` + `ChatPanel.tsx`：IPC 事件订阅链路 + 挂载到 `ChatPanel` 顶部
  - `tests/unit/runtime/tools/todoView.test.ts` + `todoWriteTool.test.ts` + `tests/unit/runtime/sessions/SessionStore.test.ts`（新增 todo 持久化用例）+ `tests/unit/shared/toolVisibility.test.ts` + `tests/unit/runtime/permissions/todoWritePermission.test.ts` + `tests/unit/runtime/EventBus.test.ts`（todos_updated 事件）+ `tests/unit/renderer/todo/useTodoStore.test.ts` 共 80 个新测试

- **Runtime**: 新增工具批量执行调度
  - 只读工具支持并发执行，写入和 shell 工具保持顺序
  - 工具结果事件可按完成顺序发出，但模型上下文仍按原始调用顺序写回
  - 补充并发、取消、权限和图片结果回归测试

## 2026-05-27

- **fix**: 收紧聊天流的视觉稳定性
  - `src/renderer/features/chat/ChatPanel.tsx`：assistant 消息开始但还没有文字、思考或工具调用时，显示“正在思考”等待态，不再出现空白气泡
  - `src/renderer/features/chat/ChatPanel.css` / `src/renderer/features/diff/DiffViewer.css`：assistant 消息改为稳定占满当前内容列，Diff 长行限制在内部横向滚动，不再撑出窗口
  - `src/renderer/features/chat/ThinkingBlock.tsx` / `src/renderer/features/chat/StreamingFileCard.tsx`：完成后不再自动收起，避免页面高度突然塌陷
  - `tests/unit/renderer/chatExperience.test.ts`：补齐等待态、思考块和流式文件卡片的回归测试

## 2026-05-25

- **fix(T1)**: DiffViewer 不再出现 `+0 -0` 中间态
  - `src/runtime/agent/types.ts` / `src/shared/ipc/types.ts`：`diff_update` 事件新增 `phase: 'live' | 'final'` 字段，区分占位信号与终值
  - `src/main/ipc/agentHandler.ts`：`emitLiveDiffUpdate` 改为只读 manifest 文件清单，不再调用 `buildMessageDiffState`，避免在事件循环里同步跑 LCS；并通过 `setImmediate` 异步调度，确保不阻塞当前 EventBus 调用栈
  - `src/renderer/stores/useAppStore.ts`：`handleDiffUpdate` 新增 phase 参数，live 阶段不写 `messageDiffs`，仅写 `loadingDiffs` 和 `loadingDiffPlaceholders`；`loadMessageDiffs` 不再因 live 占位被错误跳过
  - `src/renderer/features/diff/DiffViewer.tsx`：loading 分支渲染文件名 + spinner，不再显示统计数字
  - `src/renderer/features/chat/ChatPanel.tsx`：调整渲染优先级，loading 时优先显示骨架，避免空 hunks 触发 `+0 -0`
- **fix(T2)**: 异步化 emitLiveDiffUpdate 调度，并添加性能埋点
  - `[perf] tool_result → diff_update: {ms}` 日志，>50ms 时升级为 warn
- **fix(T3)**: cancel 时不再向 session 残留"权限拒绝"工具结果
  - `src/runtime/agent/AgentLoop.ts`：cancel() 用 `PermissionAbortedError` reject 挂起的权限请求，`checkPermission` 捕获后返回 `{ aborted: true }`，工具循环检测到后跳过 tool_result 与 context 注入
  - `src/main/ipc/agentHandler.ts`：新增 `markActiveStreamsCancelled` 与 `dropPermissionDeniedResiduals` 双重保险，message_end 时剔除"权限拒绝: 用户拒绝"类残留，但保留模式策略拒绝（plan 模式拒写工具）
- **test**: 新增/扩展回归测试
  - `tests/unit/main/liveDiffEmission.test.ts`：phase: live 行为、LCS 不重算、异步调度
  - `tests/unit/renderer/useAppStore.test.ts`：T1 全链路回归
  - `tests/unit/runtime/AgentLoop.test.ts`：cancel 期间不产生权限拒绝
  - `tests/unit/main/verificationPermissionFlow.test.ts`：兜底过滤覆盖

## 2026-05-24

- **fix**: 收紧 S14 验证权限请求的生命周期与状态清理
  - 修改 `src/main/ipc/agentHandler.ts`：验证权限请求增加 30 秒超时自动拒绝，并在取消执行时统一清理挂起请求
  - 新增 `verification_permission_cleared` 事件与 IPC 通道，避免 renderer 留下悬挂的验证确认 UI
  - 修改 `src/renderer/App.tsx` 与 `src/renderer/stores/useAppStore.ts`：超时、取消、切 session、创建新会话和删除会话时都会清理验证权限提示
  - 调整 `tests/unit/main/verificationPermissionFlow.test.ts` 与 `tests/unit/runtime/model/abortSignal.test.ts`：补齐超时清理回归测试并修正取消语义描述

## 2026-05-23

- **fix**: 验证权限确认接入真实 IPC 交互流程
  - 修改 `src/main/ipc/agentHandler.ts`：default 模式验证不再 `return true` 直接放行，改为通过 EventBus 发出 `verification_permission_request` 事件，等待 renderer IPC 回来的用户决策
  - 新增 `verification_permission_request` AgentEvent 类型和 IPC 通道
  - 新增 `respond-verification-permission` IPC handler，resolve 挂起的权限 Promise
  - 修改 `src/renderer/stores/useAppStore.ts`：新增 `pendingVerificationRequest` 状态、`handleVerificationPermissionRequest` 和 `respondVerificationPermission` actions
  - 修改 `src/renderer/App.tsx`：监听 `agent:verification-permission-request` 事件
  - 修改 `src/renderer/features/chat/ChatPanel.tsx`：展示验证权限确认 UI（允许/跳过）
  - 新增 `tests/unit/main/verificationPermissionFlow.test.ts`（4 个测试）：验证 permissionCallback 闭包的 EventBus 交互、用户允许/拒绝、事件流累积

## 2026-05-23

- **feat**: 补齐 Mini Coding Workbench 最小闭环（S14）
  - 新增 `src/runtime/agent/contextBuilder.ts`：从 session 历史恢复模型对话上下文，实现真正的多轮对话（user/assistant/tool/thinking 完整恢复）
  - 修改 `src/runtime/agent/AgentLoop.ts`：新增 `injectHistory()` 方法接收预组装历史上下文；调模型时传入 AbortSignal 实现真正的请求级取消
  - 修改 `src/runtime/model/ModelClient.ts`：chat() 接口增加 `ChatOptions` 参数（含 abortSignal）
  - 修改 `src/runtime/model/OpenAICompatibleModelClient.ts`：fetch 传入 signal，区分 AbortError 和 API 错误，流读取中检查 abort 状态
  - 修改 `src/main/ipc/agentHandler.ts`：发送消息前用 contextBuilder 恢复历史；消息完成后自动触发验证；验证摘要追加到 SessionMessage
  - 新增 `src/runtime/verification/`：验证服务模块（types/strategy/runner/service），按 test>lint>build 优先级探测并执行验证命令
  - 修改 `src/renderer/App.tsx`：监听 `agent:verification-result` 事件
  - 修改 `src/renderer/stores/useAppStore.ts`：ExtendedMessage 增加 verificationSummary，新增 handleVerificationResult handler
  - 修改 `src/renderer/features/chat/ChatPanel.tsx`：在 assistant 消息下展示验证结果摘要（成功/失败区分）
  - 修改 `src/runtime/sessions/types.ts`：SessionMessage 增加 verificationSummary 字段
  - 修改 `src/shared/session/types.ts`：Message 增加 verificationSummary 字段
  - 修改 `src/main/ipc/sessionMessageMapper.ts`：传递 verificationSummary 到 renderer
  - 新增 31 个测试（contextBuilder 9 + abortSignal 4 + verification 12 + regression 6）

- **fix**: S14 架构收口（代码审查修复）
  - 修改 `src/runtime/model/types.ts`：ChatEvent 增加 `cancelled` 事件类型，用户取消和 API 错误语义分离
  - 修改 `src/runtime/model/OpenAICompatibleModelClient.ts`：取消时发射 `cancelled` 而非 `error`
  - 修改 `src/runtime/agent/AgentLoop.ts`：对 `cancelled` 事件走独立分支，不进入 error 状态
  - 重写 `src/runtime/verification/service.ts`：服务自包含闭环，所有状态通过参数传入，不依赖全局变量
  - 新增 `src/runtime/verification/format.ts`：格式化逻辑独立，验证服务不堆在 agentHandler 里
  - 修改 `src/runtime/verification/types.ts`：新增 `PermissionCallback` 类型，default 模式需权限确认
  - 重写 `src/main/ipc/agentHandler.ts`：删除 5 个进程级全局变量，改用闭包捕获 + MessageContext 参数传递；hasModifications 改用 checkpoint manifest 判定而非工具名猜测
  - 新增 6 个测试（entryIntegration 4 + verification permission 2）

- **fix**: 收口 S13 的历史恢复、Plan 提示词与思考计时问题
  - 新增 `src/main/ipc/sessionMessageMapper.ts`：统一恢复持久化消息，历史会话重新加载时保留 `blocks`，并安全解析工具参数
  - 新增 `src/runtime/agent/modePrompt.ts`：按 mode 注入系统提示词，Plan 模式明确为只读规划模式，不再把完整实现正文当作写入替代
  - 修改 `src/runtime/agent/AgentLoop.ts`：隐藏工具调用继续回传拒绝结果给模型，但不进入 UI 事件流，避免空白或半截回复
  - 修改 `src/renderer/features/chat/ChatPanel.tsx` 与 `renderingPolicy.ts`：只有最后一个思考块继续计时，Plan 模式不渲染被策略禁止的写入工具卡，权限拒绝时隐藏 Arguments
  - 修改 `src/renderer/stores/useAppStore.ts`：旧会话兼容恢复时清理历史 `<think>` 标签，正文不再混入思考内容

- **feat**: S13 修复 Plan 工具暴露、思考泄露与顺序渲染
  - 新增 `src/runtime/model/ThinkTagParser.ts`：四态流式状态机，从 delta.content 中剥离 `<think'>...</think'>` 标签，正确产出 thinking_delta 和 text_delta，状态跨 chunk 保持
  - 修改 `src/runtime/model/OpenAICompatibleModelClient.ts`：delta.content 经过 ThinkTagParser 处理，流结束时冲刷缓冲区
  - 修改 `src/runtime/agent/AgentLoop.ts`：Plan 模式下只向模型暴露只读工具 schema，被禁止的工具调用不发射 tool_call 事件
  - 新增 `src/shared/session/types.ts` 中 ThinkingBlock/TextBlock/ToolBlock/MessageBlock 联合类型，Message 接口增加 blocks 字段
  - 修改 `src/renderer/stores/useAppStore.ts`：流式事件按顺序维护 blocks 数组，旧消息兼容构造 blocks
  - 修改 `src/renderer/features/chat/ChatPanel.tsx`：按 blocks 顺序渲染 thinking→text→tool→text，替代旧的分桶渲染
  - 修改 `src/main/ipc/agentHandler.ts`：StreamAccumulator 累积 blocks 并持久化到 SessionMessage
  - 新增 19 个单元测试（thinkTagParser 15 + toolFilter 4）

## 2026-05-21

- **feat**: 实现 S9 SessionStore + 回退能力
  - 新增 `src/runtime/sessions/types.ts`：会话类型定义（SessionSummary、SessionData、SessionMessage、SessionToolCall）
  - 新增 `src/runtime/sessions/SessionStore.ts`：会话持久化模块，支持创建/加载/列表/删除会话、追加消息
  - 新增 `src/runtime/checkpoints/restore.ts`：按文件拒绝（rejectFile）和按消息回退（revertToMessage），清理 checkpoint 目录和会话历史
  - 新增 `src/main/ipc/sessionHandler.ts`：会话管理和回退操作的 IPC handler（load-sessions、load-session、create-session、accept-file、reject-file、rollback-message）
  - 更新 `shared/session/types.ts`：新增 SessionDetail 类型（继承 Session + messages）
  - 更新 `shared/ipc/types.ts` 和 `channels.ts`：新增 create-session IPC 通道，load-session 返回 SessionDetail
  - 更新 `main/ipc/agentHandler.ts`：注入 CheckpointManager 和 SessionStore，每轮消息后保存会话快照
  - 更新 `main/ipc/registerHandlers.ts`：注册 sessionHandler
  - 更新 `renderer/stores/useAppStore.ts`：selectProject 通过 IPC 创建真实会话，selectSession 从后端加载历史消息，新增 rollbackMessage 和 rejectFile 方法
  - 新增 30 个单元测试（SessionStore 17 + restore 13）
  - 补齐流式 assistant 内容与工具结果的历史恢复逻辑，避免回退后把 arguments 误展示成 result
  - 新增 `SessionStore.updateMode()`，让会话 mode 真正持久化到磁盘，而不是只停留在主进程内存
  - 更新 `set-mode` IPC 契约，切换模式时同步写回当前会话；加载/创建会话时同步主进程 mode
  - 补充 5 个回归测试（SessionStore mode 持久化 2 个 + renderer 历史恢复/回退 2 个 + IPC 契约 1 个）

## 2026-05-21

- **feat**: 实现 S8 Settings UI（模型配置）
  - 新增 `src/runtime/model/config.ts`：配置持久化与校验的统一模块
    - `validateModelConfig`：字段级校验（baseUrl 必须 http/https 开头、apiKey 非空、modelId 非空），trim 前后空白
    - `saveModelConfig`：校验通过后持久化到磁盘，校验失败抛异常；返回 trim 后的合法配置
    - `loadModelConfig`：从磁盘加载配置，复用 `validateModelConfig` 做强校验，坏配置静默返回 null
  - 重构 `configHandler.ts`：去除冗余校验逻辑，统一由 `saveModelConfig` / `loadModelConfig` 负责校验和读写
  - 重构 `main/index.ts`：启动加载配置改用 `loadModelConfig` 模块，移除内联 fs 读写
  - 完善 `SettingsModal.tsx`：字段级错误展示、URL 格式校验、输入变化时自动清除对应错误
  - 修复 `OpenAICompatibleModelClient` URL 拼接：从 `/v1/chat/completions` 改为 `/chat/completions`，避免用户填写含 `/v1` 的 baseUrl 后请求打到 `/v1/v1/`
  - 新增 25 个单元测试覆盖：校验成功/失败/边界、配置读写/覆盖/容错、save 校验抛异常、load 校验拦截坏配置（缺 apiKey、空 apiKey、非法 URL）

## 2026-05-21

- **feat**: 实现 S7 PermissionManager + bashTool
  - 实现 `PermissionManager`：三模式权限决策引擎（plan deny / default ask / auto allow 危险 deny）
  - 实现 `rules.ts`：规则表 + 危险命令黑名单检测（Unix + Windows 双平台覆盖）
  - 实现 `permissions/types.ts`：权限查询、决策结果、风险等级类型定义
  - 实现 `bashTool`：Shell 命令执行，基于 `child_process.exec`，支持超时终止 + AbortSignal 取消
  - 更新 `AgentLoop`：集成权限判断，ask 模式发射 `permission_request`（含 messageId、riskLevel、reason）
  - 更新 `agentHandler`：注册全部 7 个工具、注入 PermissionManager、同步运行模式、注册 respond-permission IPC
  - 修复 IPC 类型 `permission_request` 补齐 messageId，risk 改为结构化（riskLevel + reason）
  - 新增 33 个单元测试（PermissionManager 23 个 + bashTool 10 个）
  - 补齐 renderer 权限确认弹窗与状态管理，允许/拒绝可回传 runtime
  - 修复 `bashTool` 取消只杀 shell 不杀子进程的问题，改为终止整棵命令进程树
  - 额外新增 5 个回归测试（AgentLoop 权限链路 2 个 + renderer 权限状态 2 个 + bash 后台子进程清理 1 个）

## 2026-05-21

- **feat**: 实现 S6 CheckpointManager + 写入工具
  - 实现 `CheckpointManager`：写前备份、manifest 管理、事务边界控制
  - 实现 `editTool`：精确字符串替换修改已有文件，支持歧义检测
  - 实现 `writeTool`：整文件写入/新建，自动创建目录
  - 更新 `AgentLoop`：集成 checkpoint 事务管理、plan 模式写入拦截
  - 扩展 `ToolContext` 类型，支持 checkpoint 注入
  - 新增 24 个单元测试（CheckpointManager 9 个 + 写入工具 15 个）
